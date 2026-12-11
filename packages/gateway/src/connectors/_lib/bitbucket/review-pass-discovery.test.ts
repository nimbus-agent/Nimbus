import { describe, expect, test } from "bun:test";

import { ProviderRateLimiter } from "../../../sync/rate-limiter.ts";
import { createBitbucketSyncable } from "../../bitbucket-sync.ts";
import { decodeNimbusJsonCursorObject } from "../../nimbus-json-cursor.ts";
import {
  cursor,
  ENSURE_MCP,
  h,
  installStubbedFetch,
  json,
  listCalls,
  listedPr,
  OWNER,
  PREFIX,
  reviewCalls,
  route,
  setup,
  status,
  withCursor,
} from "./__fixtures__/review-pass-harness.ts";
import {
  BITBUCKET_WORKSPACES_PER_PASS,
  type BitbucketOpenPr,
  type BitbucketReviewCursor,
  decodeBitbucketReviewCursor,
  encodeBitbucketReviewCursor,
} from "./cursor.ts";

/**
 * The Bitbucket review pass's resumable workspace discovery (Phase 8.5 slice 3): a pass lists at most
 * `BITBUCKET_WORKSPACES_PER_PASS` workspaces, round-robin from the cursor's `workspaceOffset`, so the limiter's
 * burst of 5 still leaves tokens for the pull requests however many workspaces there are.
 */

installStubbedFetch();

const sync = (ctx: ReturnType<typeof setup>["ctx"], cur: string | null) =>
  createBitbucketSyncable(ENSURE_MCP).sync(ctx, cur);

const review = (raw: string | null): BitbucketReviewCursor =>
  decodeBitbucketReviewCursor(decodeNimbusJsonCursorObject(raw, PREFIX) ?? {});
/** A stored open set in the cursor's own tuple form. */
const tuples = (openPrs: BitbucketOpenPr[]): unknown =>
  encodeBitbucketReviewCursor({ openPrs })["openPrs"];

const listedSpace = (url: string): string => new URL(url).pathname.split("/")[3] ?? "";
const detailCalls = () => reviewCalls().filter((c) => /pullrequests\/\d+$/.test(c.url));

/** One open pull request per workspace, `<ws>/app#<n>`, numbered by the workspace's position. */
const oneEach = (spaces: readonly string[]) =>
  route([], {
    list: (ws) =>
      json({ values: [listedPr(spaces.indexOf(ws) + 1, undefined, `${ws}/app`)], next: null }),
  });

/** A limiter that grants `n` `tryAcquire` tokens per pass (`grant` refills), and never blocks `acquire`. */
function perPassLimiter(): ProviderRateLimiter & { grant(n: number): void } {
  const l = new ProviderRateLimiter() as ProviderRateLimiter & { grant(n: number): void };
  let left = 0;
  l.acquire = async () => {};
  l.tryAcquire = async () => {
    if (left <= 0) return false;
    left -= 1;
    return true;
  };
  l.grant = (n) => {
    left = n;
  };
  return l;
}

describe("the Bitbucket review pass: resumable workspace discovery", () => {
  const SIX = ["wa", "wb", "wc", "wd", "we", "wf"];

  test("with the real limiter's burst of 5 and six workspaces, the first pass still fetches a PR's detail", async () => {
    const limiter = new ProviderRateLimiter();
    // The main sync's own blocking `acquire` is not what this test measures; the pass's `tryAcquire` is real.
    limiter.acquire = async () => {};
    const { ctx } = setup(limiter);
    oneEach(SIX);
    const r = await sync(ctx, cursor({ workspaces: SIX }));
    expect(listCalls()).toHaveLength(BITBUCKET_WORKSPACES_PER_PASS);
    expect(detailCalls().length).toBeGreaterThanOrEqual(1);
    expect(review(r.cursor).workspaceOffset).toBe(2);
  });

  test("over successive passes of 5 tokens, every workspace is listed, round-robin", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setup(limiter);
    const five = SIX.slice(0, 5);
    oneEach(five);
    const seen: string[][] = [];
    let cur: string | null = cursor({ workspaces: five });
    for (let pass = 0; pass < 3; pass++) {
      h.calls = [];
      limiter.grant(5);
      const r = await sync(ctx, cur);
      seen.push(listCalls().map((c) => listedSpace(c.url)));
      expect(detailCalls().length).toBeGreaterThanOrEqual(1);
      cur = withCursor(r.cursor, { reviewsAt: null });
    }
    expect(seen).toEqual([
      ["wa", "wb"],
      ["wc", "wd"],
      ["we", "wa"],
    ]);
    // Each workspace's pull request reached the open set as its workspace was listed.
    expect(
      review(cur)
        .openPrs?.map((p) => p.repo)
        .toSorted(),
    ).toEqual(five.map((ws) => `${ws}/app`));
  });

  test("a failed workspace listing keeps its stored PRs and the offset moves past it", async () => {
    const limiter = perPassLimiter();
    const { ctx, warns } = setup(limiter);
    const stored = [
      { repo: "wa/app", id: 1, updatedAtMs: 1_000, fetchedAtMs: 5_000 },
      { repo: "wb/app", id: 2, updatedAtMs: 1_000, fetchedAtMs: 5_000 },
      { repo: "wb/app", id: 3, updatedAtMs: 1_000, fetchedAtMs: null },
    ];
    // wa fails; wb lists #2 (still open) and #4 (new), and #3 has closed.
    route([], {
      list: (ws) =>
        ws === "wa"
          ? status(500)
          : json({
              values: [
                listedPr(2, "1970-01-01T00:00:01Z", "wb/app"),
                listedPr(4, "2026-11-02T00:00:00Z", "wb/app"),
              ],
              next: null,
            }),
    });
    // Two tokens: both listings, none left to visit, so every fetchedAtMs is what the merge made it.
    limiter.grant(2);
    const r = await sync(
      ctx,
      cursor({
        workspaces: ["wa", "wb", "wc"],
        ownerUuid: OWNER,
        openPrs: tuples(stored),
        workspaceOffset: 0,
      }),
    );
    expect(warns.some((w) => w.includes("workspace_skipped"))).toBe(true);
    const next = review(r.cursor);
    expect(next.workspaceOffset).toBe(2);
    const byKey = new Map(next.openPrs?.map((p) => [`${p.repo}#${String(p.id)}`, p]));
    expect([...byKey.keys()].toSorted()).toEqual(["wa/app#1", "wb/app#2", "wb/app#4"]);
    // wa's stored entry is untouched; wb/app#2 carried its fetchedAtMs through the merge.
    expect(byKey.get("wa/app#1")?.fetchedAtMs).toBe(5_000);
    expect(byKey.get("wb/app#2")?.fetchedAtMs).toBe(5_000);
    expect(byKey.get("wb/app#4")?.fetchedAtMs).toBeNull();
  });

  test("a workspace that always fails keeps its stored PRs and does not stall the ones after it", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setup(limiter);
    const five = SIX.slice(0, 5);
    route([], {
      list: (ws) =>
        ws === "wa"
          ? status(500)
          : json({ values: [listedPr(five.indexOf(ws) + 1, undefined, `${ws}/app`)], next: null }),
    });
    const seen: string[][] = [];
    let cur: string | null = cursor({
      workspaces: five,
      ownerUuid: OWNER,
      openPrs: tuples([{ repo: "wa/app", id: 9, updatedAtMs: 1_000, fetchedAtMs: null }]),
    });
    for (let pass = 0; pass < 3; pass++) {
      h.calls = [];
      limiter.grant(5);
      const r = await sync(ctx, cur);
      seen.push(listCalls().map((c) => listedSpace(c.url)));
      cur = withCursor(r.cursor, { reviewsAt: null });
    }
    expect(seen).toEqual([
      ["wa", "wb"],
      ["wc", "wd"],
      ["we", "wa"],
    ]);
    expect(
      review(cur)
        .openPrs?.map((p) => `${p.repo}#${String(p.id)}`)
        .toSorted(),
    ).toEqual(["wa/app#9", "wb/app#2", "wc/app#3", "wd/app#4", "we/app#5"]);
  });

  test("a budget that runs dry before a workspace's listing does not move the offset past it", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setup(limiter);
    oneEach(SIX);
    // The cached uuid saves /user: one token lists wc, the second is missing for wd.
    limiter.grant(1);
    const r = await sync(ctx, cursor({ workspaces: SIX, ownerUuid: OWNER, workspaceOffset: 2 }));
    expect(listCalls().map((c) => listedSpace(c.url))).toEqual(["wc"]);
    expect(review(r.cursor).workspaceOffset).toBe(3);
    expect(review(r.cursor).openPrs?.map((p) => p.repo)).toEqual(["wc/app"]);
  });

  test("the merged set keeps the newest 20 across the workspaces", async () => {
    const { ctx } = setup();
    // 20 stored in wa, all older than wb's 5 new ones.
    const stored = Array.from({ length: 20 }, (_, i) => ({
      repo: "wa/app",
      id: i + 1,
      updatedAtMs: Date.UTC(2026, 9, 1) + i,
      fetchedAtMs: null,
    }));
    route([], {
      list: (ws) =>
        ws === "wa"
          ? status(500)
          : json({
              values: Array.from({ length: 5 }, (_, i) =>
                listedPr(100 + i, "2026-11-02T00:00:00Z", "wb/app"),
              ),
              next: null,
            }),
    });
    const r = await sync(
      ctx,
      cursor({ workspaces: ["wa", "wb"], ownerUuid: OWNER, openPrs: tuples(stored) }),
    );
    const open = review(r.cursor).openPrs ?? [];
    expect(open).toHaveLength(20);
    expect(open.filter((p) => p.repo === "wb/app")).toHaveLength(5);
    // The five oldest of wa's fell off the cap.
    expect(open.some((p) => p.repo === "wa/app" && p.id <= 5)).toBe(false);
  });
});

describe("the Bitbucket review cursor: workspaceOffset", () => {
  test("an old cursor without an offset decodes, and a valid one round-trips", () => {
    expect(decodeBitbucketReviewCursor({ reviewsAt: 1 }).workspaceOffset).toBeUndefined();
    const c: BitbucketReviewCursor = { workspaceOffset: 3 };
    expect(decodeBitbucketReviewCursor(encodeBitbucketReviewCursor(c))).toEqual(c);
    expect(encodeBitbucketReviewCursor({})).toEqual({});
  });

  test.each([
    ["negative", -1],
    ["fractional", 1.5],
    ["a string", "2"],
    ["not finite", Number.POSITIVE_INFINITY],
  ])("a %s offset is dropped", (_n, workspaceOffset) => {
    expect(decodeBitbucketReviewCursor({ workspaceOffset }).workspaceOffset).toBeUndefined();
  });
});
