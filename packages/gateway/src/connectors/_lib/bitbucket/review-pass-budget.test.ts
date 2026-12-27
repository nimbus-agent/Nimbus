import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { DEFAULT_NIMBUS_WORKDAY_TOML } from "../../../config/nimbus-toml-workday.ts";
import { registerConnectorMeshSyncables } from "../../../platform/assemble-sync-registrations.ts";
import { ProviderRateLimiter } from "../../../sync/rate-limiter.ts";
import type { Syncable, SyncContext } from "../../../sync/types.ts";
import { createBitbucketSyncable } from "../../bitbucket-sync.ts";
import type { LazyConnectorMesh } from "../../lazy-mesh/index.ts";
import { decodeNimbusJsonCursorObject } from "../../nimbus-json-cursor.ts";
import {
  child,
  comment,
  cursor,
  ENSURE_MCP,
  h,
  installStubbedFetch,
  json,
  listCalls,
  listedPr,
  PREFIX,
  participant,
  reviewCalls,
  route,
  SECRET,
  setup,
  status,
  withCursor,
} from "./__fixtures__/review-pass-harness.ts";
import { decodeBitbucketReviewCursor } from "./cursor.ts";

/**
 * The Bitbucket review pass's budget, paging, isolation, reconciliation, rotation and cadence
 * (Phase 8.5 slice 3).
 */

installStubbedFetch();

const sync = (ctx: ReturnType<typeof setup>["ctx"], cur: string | null) =>
  createBitbucketSyncable(ENSURE_MCP).sync(ctx, cur);

const prIdOf = (url: string): number => Number(/pullrequests\/(\d+)/.exec(url)?.[1]);
const coveredPrs = (): number[] => [...new Set(reviewCalls().map((c) => prIdOf(c.url)))];
/**
 * One warning exactly as the pass logs it: fixed fields and a fixed message, so equality proves no host, URL
 * or credential can appear in it.
 */
const warnLine = (reviewPass: string, err: string, msg: string): string =>
  `${JSON.stringify({ service: "bitbucket", reviewPass, err })}${msg}`;
const noSecret = (warns: string[]): boolean =>
  !warns.some((w) => w.includes(SECRET) || w.includes("Basic "));

describe("the Bitbucket review pass: budget and caps", () => {
  test("the pass covers at most 20 open PRs across all workspaces, newest first, within 60 requests", async () => {
    const { ctx } = setup();
    // Two workspaces of 15 open PRs each; the newest 20 of the 30 are covered.
    route([], {
      list: (ws) =>
        json({
          values: Array.from({ length: 15 }, (_, i) =>
            listedPr(
              (ws === "wsa" ? 100 : 200) + i,
              new Date(
                Date.UTC(2026, 10, 1) + (ws === "wsa" ? 2 * i : 2 * i + 1) * 60_000,
              ).toISOString(),
              `${ws}/app`,
            ),
          ),
          next: null,
        }),
    });
    await sync(ctx, cursor({ workspaces: ["wsa", "wsb"] }));
    expect(new Set(reviewCalls().map((c) => prIdOf(c.url))).size).toBe(20);
    // 1 for /user, 2 for the workspaces, then 2 per PR (detail, comments) until the 60 are spent.
    expect(h.calls.filter((c) => c.url.includes("/pullrequests/")).length).toBeLessThanOrEqual(57);
    expect(h.calls.length).toBeLessThanOrEqual(60);
    for (const c of h.calls) {
      expect(c.method).toBe("GET");
      expect(c.redirect).toBe("manual");
    }
  });

  test("a budget that runs dry partway through the workspaces keeps the PRs already listed", async () => {
    const limiter = new ProviderRateLimiter();
    let left = 2; // /user, wsa; wsb gets no token
    limiter.acquire = async () => {};
    limiter.tryAcquire = async () => left-- > 0;
    const { db, ctx } = setup(limiter);
    route([], {
      list: (ws) =>
        json({ values: [listedPr(ws === "wsa" ? 1 : 2, undefined, `${ws}/app`)], next: null }),
    });
    const r = await sync(ctx, cursor({ workspaces: ["wsa", "wsb", "wsc"] }));
    expect(listCalls()).toHaveLength(1);
    const open = decodeNimbusJsonCursorObject(r.cursor, PREFIX)?.["openPrs"] as unknown[][];
    expect(open.map((t) => [t[0], t[1]])).toEqual([["wsa/app", 1]]);
    expect(
      db.query("SELECT count(*) AS n FROM item WHERE service = 'bitbucket' AND type = 'pr'").get(),
    ).toEqual({ n: 1 });
  });

  test("a limiter with no tokens ends the pass before any request, and the sync tick still succeeds", async () => {
    const limiter = new ProviderRateLimiter();
    limiter.acquire = async () => {};
    limiter.tryAcquire = async () => false;
    const { ctx } = setup(limiter);
    route([listedPr(9)]);
    const r = await sync(ctx, cursor());
    expect(r.cursor).not.toBeNull();
    expect(h.calls).toHaveLength(0);
    // No attempt stamped, so the next tick retries rather than waiting out an interval.
    const rec = decodeNimbusJsonCursorObject(r.cursor, PREFIX);
    expect(rec).not.toBeNull();
    expect(decodeBitbucketReviewCursor(rec ?? {}).reviewsAt).toBeUndefined();
  });

  test("the pass runs at most once per snapshot interval", async () => {
    const { ctx } = setup();
    route([listedPr(9)]);
    const r1 = await sync(ctx, cursor());
    expect(listCalls()).toHaveLength(1);
    h.calls = [];
    await sync(ctx, r1.cursor);
    expect(listCalls()).toHaveLength(0);
    expect(reviewCalls()).toHaveLength(0);
  });

  test("a sync the owner forced runs the pass inside its interval", async () => {
    const { ctx } = setup();
    route([listedPr(9)]);
    const r1 = await sync(ctx, cursor());
    h.calls = [];
    await sync({ ...ctx, forced: true } as SyncContext, r1.cursor);
    expect(listCalls()).toHaveLength(1);
    expect(reviewCalls().length).toBeGreaterThan(0);
  });

  test("a next link is followed on the API's origin and never off it", async () => {
    const { db, ctx } = setup();
    route([listedPr(9)], {
      comments: (_r, _i, url) =>
        new URL(url).searchParams.get("page") === "2"
          ? json({ values: [comment(12)], next: null })
          : json({
              values: [comment(11)],
              next: `${new URL(url).origin}/2.0/repositories/ws/app/pullrequests/9/comments?pagelen=100&page=2`,
            }),
    });
    const r1 = await sync(ctx, cursor());
    expect(child(db, "ws/app#9#comment-11")).not.toBeNull();
    expect(child(db, "ws/app#9#comment-12")).not.toBeNull();

    // Off-origin: never requested, and the truncated fetch deletes nothing.
    h.calls = [];
    route([listedPr(9)], {
      comments: () =>
        json({ values: [comment(11)], next: "https://evil.example/2.0/comments?page=2" }),
    });
    await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(h.calls.some((c) => new URL(c.url).hostname === "evil.example")).toBe(false);
    expect(child(db, "ws/app#9#comment-12")).not.toBeNull();
  });
});

describe("the Bitbucket review pass: reconciliation", () => {
  test("a full fetch reconciles a deleted comment and a withdrawn verdict; a truncated or failed fetch keeps them", async () => {
    const { db, ctx } = setup();
    route(
      [listedPr(9)],
      { comments: () => json({ values: [comment(11), comment(12)], next: null }) },
      [participant("aaa", { approved: true }), participant("bbb", { approved: true })],
    );
    const r1 = await sync(ctx, cursor());
    expect(child(db, "ws/app#9#comment-12")).not.toBeNull();
    expect(child(db, "ws/app#9#reviewer-bbb")).not.toBeNull();

    // Truncated: the endpoint keeps answering with a next page until the cap.
    h.calls = [];
    route(
      [listedPr(9)],
      {
        comments: (_r, _i, url) =>
          json({
            values: [comment(11)],
            next: `${new URL(url).origin}${new URL(url).pathname}?x=1`,
          }),
      },
      [participant("aaa", { approved: true })],
    );
    const r2 = await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(child(db, "ws/app#9#comment-12")).not.toBeNull();
    expect(child(db, "ws/app#9#reviewer-bbb")).not.toBeNull();

    // Failed comments fetch: also keeps everything.
    route([listedPr(9)], { comments: () => status(500) }, [participant("aaa", { approved: true })]);
    const r3 = await sync(ctx, withCursor(r2.cursor, { reviewsAt: null }));
    expect(child(db, "ws/app#9#comment-12")).not.toBeNull();
    expect(child(db, "ws/app#9#reviewer-bbb")).not.toBeNull();

    // Complete: the missing comment and the withdrawn reviewer go; what was returned stays.
    route([listedPr(9)], { comments: () => json({ values: [comment(11)], next: null }) }, [
      participant("aaa", { approved: true }),
    ]);
    await sync(ctx, withCursor(r3.cursor, { reviewsAt: null }));
    expect(child(db, "ws/app#9#comment-12")).toBeNull();
    expect(child(db, "ws/app#9#reviewer-bbb")).toBeNull();
    expect(child(db, "ws/app#9#comment-11")).not.toBeNull();
    expect(child(db, "ws/app#9#reviewer-aaa")).not.toBeNull();
    // The pull request row itself is never a child of its own reconciliation.
    expect(child(db, "ws/app#9")?.type).toBe("pr");
  });

  test("a failed detail fetch keeps stored verdicts", async () => {
    const { db, ctx } = setup();
    route([listedPr(9)], {}, [participant("aaa", { approved: true })]);
    const r1 = await sync(ctx, cursor());
    route([listedPr(9)], { detail: () => status(500) });
    await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(child(db, "ws/app#9#reviewer-aaa")).not.toBeNull();
  });
});

describe("the Bitbucket review pass: isolation", () => {
  test("a 429 goes through the limiter penalty, ends the pass without failing the tick, and logs no secret", async () => {
    const limiter = new ProviderRateLimiter();
    limiter.acquire = async () => {};
    limiter.tryAcquire = async () => true;
    const penalties: number[] = [];
    limiter.penalise = (_p, ms) => void penalties.push(ms);
    const { db, ctx, warns } = setup(limiter);
    route([listedPr(9), listedPr(8, "2026-11-01T00:00:00Z")], {
      detail: (_r, id) =>
        id === 9
          ? json({ id, participants: [participant("aaa", { approved: true })] })
          : status(429),
    });
    const r = await sync(ctx, cursor());
    expect(r.cursor).toContain("nimbus-bbkt1:");
    expect(child(db, "ws/app#9#reviewer-aaa")).not.toBeNull();
    expect(penalties.length).toBeGreaterThan(0);
    expect(warns).toEqual([
      warnLine(
        "failed",
        "Bitbucket review pass: rate limited (429)",
        "review pass ended early; the main sync is unaffected",
      ),
    ]);
    expect(noSecret(warns)).toBe(true);
  });

  test("a failing request logs no credentialed URL", async () => {
    const { ctx, warns } = setup();
    route([listedPr(9)]);
    const inner = h.handler;
    h.handler = (url) => {
      if (/pullrequests\/9$/.test(url)) throw new Error(`connect failed to ${url} with ${SECRET}`);
      return inner(url);
    };
    await sync(ctx, cursor());
    expect(warns).toEqual([
      warnLine(
        "pr_skipped",
        "Bitbucket review pass: request failed",
        "review pass skipped one pull request",
      ),
    ]);
    expect(noSecret(warns)).toBe(true);
  });

  test("a throwing index lookup inside the pass leaves the sync tick successful", async () => {
    for (const member of ["itemMetadata", "listChildItems"] as const) {
      const { ctx, warns } = setup();
      (ctx as unknown as Record<string, unknown>)[member] = () => {
        throw new Error(`${member} blew up`);
      };
      route([listedPr(9)], { comments: () => json({ values: [comment(11)], next: null }) }, [
        participant("aaa", { approved: true }),
      ]);
      const r = await sync(ctx, cursor());
      expect(r.cursor).toContain("nimbus-bbkt1:");
      expect(r.itemsDeleted).toBe(0);
      expect(warns.some((w) => w.includes("review pass") && w.includes(`${member} blew up`))).toBe(
        true,
      );
    }
  });

  test("a failed GET /user ends the pass and the tick still succeeds", async () => {
    const { ctx, warns } = setup();
    route([listedPr(9)], { user: () => status(500) });
    const r = await sync(ctx, cursor());
    expect(r.cursor).toContain("nimbus-bbkt1:");
    expect(warns.some((w) => w.includes("review pass ended early"))).toBe(true);
    expect(listCalls()).toHaveLength(0);
  });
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

describe("the Bitbucket review pass: rotation", () => {
  const three = [
    listedPr(9, "2026-11-03T00:00:00Z"),
    listedPr(8, "2026-11-02T00:00:00Z"),
    listedPr(7, "2026-11-01T00:00:00Z"),
  ];

  test("with N tokens per pass, the PR after the first N is covered on the next pass", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setup(limiter);
    route(three);
    // /user and the workspace list on the first pass, then two for one PR (detail, comments).
    limiter.grant(4);
    const r1 = await sync(ctx, cursor());
    expect(coveredPrs()).toEqual([9]);

    // The owner uuid is cached, so a pass needs one token fewer for the list.
    h.calls = [];
    limiter.grant(3);
    const r2 = await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(coveredPrs()).toEqual([8]);

    h.calls = [];
    limiter.grant(3);
    const r3 = await sync(ctx, withCursor(r2.cursor, { reviewsAt: null }));
    expect(coveredPrs()).toEqual([7]);

    // Everyone has been fetched and nothing changed: the longest-unfetched (9) comes round again.
    h.calls = [];
    limiter.grant(3);
    await sync(ctx, withCursor(r3.cursor, { reviewsAt: null }));
    expect(coveredPrs()).toEqual([9]);
  });

  test("a PR whose fetch failed is not stamped, so it is retried first", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setup(limiter);
    route(three.slice(0, 2), {
      comments: (_r, id) => (id === 9 ? status(500) : json({ values: [], next: null })),
    });
    limiter.grant(20);
    const r1 = await sync(ctx, cursor());
    h.calls = [];
    limiter.grant(3);
    await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(coveredPrs()).toEqual([9]);
  });
});

describe("the snapshot interval", () => {
  test("the snapshot interval reaches the Bitbucket syncable", async () => {
    const sixMinutesAgo = Date.now() - 6 * 60_000;
    // 5 minutes: the last attempt 6 minutes ago is due. 240 minutes: it is not.
    const due = setup();
    route([listedPr(9)]);
    await createBitbucketSyncable({ ...ENSURE_MCP, snapshotIntervalMinutes: () => 5 }).sync(
      due.ctx,
      cursor({ reviewsAt: sixMinutesAgo }),
    );
    expect(listCalls()).toHaveLength(1);

    h.calls = [];
    const notDue = setup();
    await createBitbucketSyncable({ ...ENSURE_MCP, snapshotIntervalMinutes: () => 240 }).sync(
      notDue.ctx,
      cursor({ reviewsAt: sixMinutesAgo }),
    );
    expect(listCalls()).toHaveLength(0);
  });

  test("the production registration hands the interval to the Bitbucket syncable", async () => {
    const out: Syncable[] = [];
    const mesh = new Proxy(
      {},
      { get: () => () => Promise.resolve() },
    ) as unknown as LazyConnectorMesh;
    let asked = 0;
    registerConnectorMeshSyncables({ register: (s) => void out.push(s) }, mesh, {
      db: new Database(":memory:"),
      pagerdutyMaxPagesPerSync: 1,
      workdayConfig: DEFAULT_NIMBUS_WORKDAY_TOML,
      discordHistoryDays: 90,
      briefingSnapshotIntervalMinutes: () => {
        asked += 1;
        return 240;
      },
    });
    const bitbucket = out.find((s) => s.serviceId === "bitbucket");
    const { ctx } = setup();
    route([listedPr(9)]);
    await bitbucket?.sync(ctx, cursor({ reviewsAt: Date.now() - 6 * 60_000 }));
    expect(asked).toBeGreaterThan(0);
    // 240 minutes: not due, so the list was never asked for.
    expect(listCalls()).toHaveLength(0);
  });
});
