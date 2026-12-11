import { describe, expect, test } from "bun:test";
import { ProviderRateLimiter } from "../../../sync/rate-limiter.ts";
import { createBitbucketSyncable } from "../../bitbucket-sync.ts";
import {
  child,
  cursor,
  ENSURE_MCP,
  h,
  installStubbedFetch,
  json,
  listCalls,
  listedPr,
  metaOf,
  participant,
  reviewCalls,
  route,
  setup,
  status,
} from "./__fixtures__/review-pass-harness.ts";

/**
 * The Bitbucket review pass's malformed-payload, ordering and failure edges (Phase 8.5 slice 3),
 * split from `review-pass.test.ts` and `review-pass-budget.test.ts`.
 */

installStubbedFetch();

/** A thrown value that is not an Error (typed `unknown`, so it is not a thrown literal). */
const NON_ERROR_VALUE: unknown = "plain string";

const sync = (ctx: ReturnType<typeof setup>["ctx"], cur: string | null) =>
  createBitbucketSyncable(ENSURE_MCP).sync(ctx, cur);

const prIdOf = (url: string): number => Number(/pullrequests\/(\d+)/.exec(url)?.[1]);

describe("the Bitbucket review pass: the open-PR list", () => {
  test("a listed entry with no id, no repository or a malformed repo name is dropped; a missing updated_on sorts last", async () => {
    const { db, ctx } = setup();
    const noRepo = { ...listedPr(1), destination: {} };
    const badName = listedPr(2, "2026-11-02T00:00:00Z", "no-slash");
    const noId = { ...listedPr(3), id: undefined };
    const noDate = { ...listedPr(4), updated_on: undefined };
    route([noRepo, badName, noId, noDate, listedPr(5, "2026-11-02T00:00:00Z")]);
    await sync(ctx, cursor());
    expect(child(db, "ws/app#5")?.type).toBe("pr");
    expect(child(db, "ws/app#4")?.type).toBe("pr");
    for (const dropped of ["ws/app#1", "ws/app#3"]) expect(child(db, dropped)).toBeNull();
    // Of the survivors, the dated one is visited before the undated one.
    expect([...new Set(reviewCalls().map((c) => prIdOf(c.url)))]).toEqual([5, 4]);
  });

  test("equal update times order by repo name, then by number", async () => {
    const { ctx } = setup();
    const t = "2026-11-02T00:00:00Z";
    route([
      listedPr(8, t, "ws/zeta"),
      listedPr(7, t, "ws/alpha"),
      listedPr(3, t, "ws/alpha"),
      listedPr(9, t, "ws/alpha"),
    ]);
    await sync(ctx, cursor());
    expect([...new Set(reviewCalls().map((c) => prIdOf(c.url)))]).toEqual([3, 7, 9, 8]);
  });

  test("a list payload whose values is not an array skips that workspace and the pass goes on", async () => {
    const { ctx, warns } = setup();
    route([], {
      list: (ws) =>
        ws === "bad"
          ? json({ values: "nope" })
          : json({ values: [listedPr(6, undefined, "good/app")], next: null }),
    });
    await sync(ctx, cursor({ workspaces: ["bad", "good"] }));
    expect(listCalls()).toHaveLength(2);
    expect(warns.some((w) => w.includes("workspace_skipped"))).toBe(true);
    expect(reviewCalls().map((c) => prIdOf(c.url))).toContain(6);
  });

  test("a workspace request that throws a non-Error value is skipped with the generic message, and the tick succeeds", async () => {
    const { ctx, warns } = setup();
    route([listedPr(6)]);
    const inner = h.handler;
    h.handler = (url) => {
      if (/\/workspaces\//.test(url)) throw NON_ERROR_VALUE; // a non-Error rejection is the case under test
      return inner(url);
    };
    await sync(ctx, cursor());
    expect(warns.some((w) => w.includes("workspace_skipped") && w.includes("request failed"))).toBe(
      true,
    );
    expect(reviewCalls()).toHaveLength(0);
  });

  test("a 401 on a workspace list ends the pass and the tick still succeeds", async () => {
    const { ctx, warns } = setup();
    route([listedPr(6)], {
      list: (ws) => (ws === "wsa" ? status(401) : json({ values: [listedPr(6)] })),
    });
    const r = await sync(ctx, cursor({ workspaces: ["wsa", "wsb"] }));
    expect(r.cursor).toContain("nimbus-bbkt1:");
    expect(listCalls()).toHaveLength(1);
    expect(reviewCalls()).toHaveLength(0);
    expect(warns.some((w) => w.includes("review pass ended early"))).toBe(true);
  });

  test("a 429 on a workspace list is penalised, ends the pass and the tick still succeeds", async () => {
    const limiter = new ProviderRateLimiter();
    limiter.acquire = async () => {};
    limiter.tryAcquire = async () => true;
    const penalties: number[] = [];
    limiter.penalise = (_p, ms) => void penalties.push(ms);
    const { ctx } = setup(limiter);
    route([], { list: () => status(429) });
    const r = await sync(ctx, cursor({ workspaces: ["wsa", "wsb"] }));
    expect(r.cursor).toContain("nimbus-bbkt1:");
    expect(penalties.length).toBeGreaterThan(0);
    expect(listCalls()).toHaveLength(1);
  });
});

describe("the Bitbucket review pass: the owner uuid", () => {
  test.each([
    ["is absent", {}],
    ["has characters outside the allowed set", { uuid: "{bad uuid; DROP}" }],
    ["is not a string", { uuid: 42 }],
  ])("a GET /user answer whose uuid %s ends the pass before any list request", async (_n, body) => {
    const { ctx } = setup();
    route([listedPr(9)], { user: () => json(body) });
    const r = await sync(ctx, cursor());
    expect(r.cursor).toContain("nimbus-bbkt1:");
    expect(listCalls()).toHaveLength(0);
    expect(reviewCalls()).toHaveLength(0);
  });

  test("a GET /user answer that is not an object ends the pass", async () => {
    const { ctx } = setup();
    route([listedPr(9)], { user: () => json([]) });
    await sync(ctx, cursor());
    expect(listCalls()).toHaveLength(0);
  });

  test("a cached uuid with a dry budget lists nothing, and the stored open set stands", async () => {
    const limiter = new ProviderRateLimiter();
    limiter.acquire = async () => {};
    limiter.tryAcquire = async () => false;
    const { ctx } = setup(limiter);
    route([listedPr(9)]);
    const r = await sync(
      ctx,
      cursor({
        ownerUuid: "{owner-uuid}",
        openPrs: [{ repo: "ws/app", id: 9, updatedAtMs: 1, fetchedAtMs: null }],
      }),
    );
    expect(listCalls()).toHaveLength(0);
    expect(reviewCalls()).toHaveLength(0);
    expect(r.cursor).toContain("nimbus-bbkt1:");
  });
});

describe("the Bitbucket review pass: one pull request's detail", () => {
  test("a detail that is not an object keeps the PR's rows and skips it", async () => {
    const { ctx, warns } = setup();
    route([listedPr(9)], { detail: () => json([1, 2]) });
    await sync(ctx, cursor());
    expect(warns.some((w) => w.includes("pr_skipped"))).toBe(true);
  });

  test("a detail without a participants array still writes the comments", async () => {
    const { db, ctx } = setup();
    route([listedPr(9)], {
      detail: (_r, id) => json({ id, participants: "none", links: {} }),
      comments: () =>
        json({
          values: [
            {
              id: 5,
              content: { raw: "hi" },
              user: { uuid: "{bob}" },
              created_on: "2026-11-03T10:00:00Z",
              updated_on: "2026-11-03T11:00:00Z",
            },
          ],
          next: null,
        }),
    });
    await sync(ctx, cursor());
    expect(child(db, "ws/app#9#comment-5")).not.toBeNull();
  });

  test("a participant that is not an object is skipped, the others are written", async () => {
    const { db, ctx } = setup();
    route([listedPr(9)], {
      detail: (_r, id) =>
        json({
          id,
          participants: ["str", null, participant("aaa", { approved: true })],
          links: {},
        }),
    });
    await sync(ctx, cursor());
    const row = child(db, "ws/app#9#reviewer-aaa");
    expect(row).not.toBeNull();
    expect(metaOf(row)).toMatchObject({ state: "approved", reviewer_id: "aaa" });
  });
});
