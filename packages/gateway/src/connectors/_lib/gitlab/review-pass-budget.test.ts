import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { DEFAULT_NIMBUS_WORKDAY_TOML } from "../../../config/nimbus-toml-workday.ts";
import { registerConnectorMeshSyncables } from "../../../platform/assemble-sync-registrations.ts";
import { ProviderRateLimiter } from "../../../sync/rate-limiter.ts";
import type { Syncable, SyncContext } from "../../../sync/types.ts";
import { createGitlabSyncable } from "../../gitlab-sync.ts";
import type { LazyConnectorMesh } from "../../lazy-mesh/index.ts";
import {
  child,
  cursor,
  ENSURE_MCP,
  h,
  installStubbedFetch,
  json,
  mrHit,
  note,
  PAT,
  reviewCalls,
  reviewer,
  route,
  setup,
  status,
  withCursor,
} from "./__fixtures__/review-pass-harness.ts";
import { decodeGitlabCursor } from "./cursor.ts";

/**
 * The GitLab review pass's budget, paging, isolation, reconciliation and cadence (Phase 8.5 slice 3).
 */

installStubbedFetch();

/**
 * One warning exactly as the pass logs it: fixed fields and a fixed message, so equality proves no host, URL
 * or token can appear in it.
 */
const warnLine = (reviewPass: string, err: string, msg: string): string =>
  `${JSON.stringify({ service: "gitlab", reviewPass, err })}${msg}`;

const sync = (ctx: ReturnType<typeof setup>["ctx"], cur: string | null) =>
  createGitlabSyncable(ENSURE_MCP).sync(ctx, cur);

const listCalls = () => h.calls.filter((c) => new URL(c.url).pathname === "/api/v4/merge_requests");

describe("the GitLab review pass: budget and caps", () => {
  test("the pass covers at most 20 open MRs, 60 requests in all, every one a manual-redirect GET", async () => {
    const { ctx } = setup();
    // 25 merge requests; the list answers more than the pass will take.
    route(
      Array.from({ length: 25 }, (_, i) =>
        mrHit(i + 1, new Date(Date.UTC(2026, 10, 1) + (i + 1) * 60_000).toISOString()),
      ),
    );
    await sync(ctx, cursor());
    const covered = new Set(reviewCalls().map((c) => /merge_requests\/(\d+)\//.exec(c.url)?.[1]));
    expect(covered.size).toBe(20);
    // The pass spends one token on the list and 2 per MR: 41 of the 60 requests.
    expect(reviewCalls()).toHaveLength(40);
    for (const c of h.calls.filter((x) => x.url.includes("/merge_requests"))) {
      expect(c.method).toBe("GET");
      expect(c.redirect).toBe("manual");
    }
  });

  test("a limiter with no tokens ends the pass before any request, and the sync tick still succeeds", async () => {
    const limiter = new ProviderRateLimiter();
    limiter.acquire = async () => {};
    limiter.tryAcquire = async () => false;
    const { ctx } = setup(limiter);
    route([mrHit(9)]);
    const r = await sync(ctx, cursor());
    expect(r.cursor).not.toBeNull();
    expect(listCalls()).toHaveLength(0);
    // No attempt stamped, so the next tick retries rather than waiting out an interval.
    const decoded = decodeGitlabCursor(r.cursor);
    expect(decoded).not.toBeNull();
    expect(decoded?.reviewsAt).toBeUndefined();
  });

  test("the pass runs at most once per snapshot interval", async () => {
    const { ctx } = setup();
    route([mrHit(9)]);
    const r1 = await sync(ctx, cursor());
    expect(listCalls()).toHaveLength(1);
    h.calls = [];
    await sync(ctx, r1.cursor);
    expect(listCalls()).toHaveLength(0);
    expect(reviewCalls()).toHaveLength(0);
  });

  test("a sync the owner forced runs the pass inside its interval", async () => {
    const { ctx } = setup();
    route([mrHit(9)]);
    const r1 = await sync(ctx, cursor());
    h.calls = [];
    await sync({ ...ctx, forced: true } as SyncContext, r1.cursor);
    expect(listCalls()).toHaveLength(1);
    expect(reviewCalls().length).toBeGreaterThan(0);
  });

  test("a next link is followed on the API's origin and never off it", async () => {
    const { db, ctx } = setup();
    route([mrHit(9)], {
      discussions: (_n, url) =>
        new URL(url).searchParams.get("page") === "2"
          ? json([{ id: "d2", notes: [note(12)] }])
          : json([{ id: "d1", notes: [note(11)] }], {
              link: `<${new URL(url).origin}/api/v4/projects/g%2Fp/merge_requests/9/discussions?per_page=100&page=2>; rel="next"`,
            }),
    });
    const r1 = await sync(ctx, cursor());
    expect(child(db, "g/p!9#comment-11")).not.toBeNull();
    expect(child(db, "g/p!9#comment-12")).not.toBeNull();

    // Off-origin: never requested, and the truncated fetch deletes nothing.
    h.calls = [];
    route([mrHit(9)], {
      discussions: () =>
        json([{ id: "d1", notes: [note(11)] }], {
          link: '<https://evil.example/api/v4/projects/g%2Fp/merge_requests/9/discussions?page=2>; rel="next"',
        }),
    });
    await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(h.calls.some((c) => new URL(c.url).hostname === "evil.example")).toBe(false);
    expect(child(db, "g/p!9#comment-12")).not.toBeNull();
  });
});

describe("the GitLab review pass: reconciliation", () => {
  test("a full fetch reconciles a deleted note; a truncated or failed fetch keeps it", async () => {
    const { db, ctx } = setup();
    const both = () => json([{ id: "d", notes: [note(11), note(12)] }]);
    route([mrHit(9)], { discussions: both });
    const r1 = await sync(ctx, cursor());
    expect(child(db, "g/p!9#comment-12")).not.toBeNull();

    // Truncated: the endpoint keeps answering with a next page until the cap.
    h.calls = [];
    route([mrHit(9)], {
      discussions: (_n, url) =>
        json([{ id: "d", notes: [note(11)] }], {
          link: `<${new URL(url).origin}/api/v4/projects/g%2Fp/merge_requests/9/discussions?page=2>; rel="next"`,
        }),
    });
    const r2 = await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(h.calls.filter((c) => c.url.includes("/discussions"))).toHaveLength(5);
    expect(child(db, "g/p!9#comment-12")).not.toBeNull();

    // Failed: a 500 on the discussions endpoint.
    route([mrHit(9)], { discussions: () => status(500) });
    const r3 = await sync(ctx, withCursor(r2.cursor, { reviewsAt: null }));
    expect(child(db, "g/p!9#comment-12")).not.toBeNull();

    // Full, without it: deleted; the MR row stays.
    route([mrHit(9)], { discussions: () => json([{ id: "d", notes: [note(11)] }]) });
    await sync(ctx, withCursor(r3.cursor, { reviewsAt: null }));
    expect(child(db, "g/p!9#comment-12")).toBeNull();
    expect(child(db, "g/p!9#comment-11")).not.toBeNull();
    expect(child(db, "g/p!9")).not.toBeNull();
  });

  test("a failed /reviewers (not a 404) keeps stored verdicts", async () => {
    const { db, ctx } = setup();
    route([mrHit(9)], { reviewers: () => json([reviewer(1, "approved")]) });
    const r1 = await sync(ctx, cursor());
    route([mrHit(9)], { reviewers: () => status(500) });
    await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(child(db, "g/p!9#reviewer-1")).not.toBeNull();
  });
});

describe("the GitLab review pass: isolation", () => {
  test("a rate-limited pass stops without failing the sync tick, and logs no token", async () => {
    const { db, ctx, warns } = setup();
    route([mrHit(9), mrHit(8, "2026-11-01T00:00:00Z")], {
      reviewers: (n) => (n === 9 ? json([reviewer(1, "approved")]) : status(429)),
    });
    const r = await sync(ctx, cursor());
    expect(r.cursor).toContain("nimbus-glab1:");
    expect(child(db, "g/p!9#reviewer-1")).not.toBeNull();
    expect(warns).toEqual([
      warnLine(
        "failed",
        "GitLab review pass: rate limited (429)",
        "review pass ended early; the main sync is unaffected",
      ),
    ]);
    expect(warns.some((w) => w.includes(PAT))).toBe(false);
  });

  test("a failing request logs no credentialed URL", async () => {
    const { ctx, warns } = setup();
    route([mrHit(9)]);
    const inner = h.handler;
    h.handler = (url) => {
      if (url.includes("/reviewers")) throw new Error(`connect failed to ${url} with ${PAT}`);
      return inner(url);
    };
    await sync(ctx, cursor());
    expect(warns).toEqual([
      warnLine(
        "mr_skipped",
        "GitLab review pass: request failed",
        "review pass skipped one merge request",
      ),
    ]);
    expect(warns.some((w) => w.includes(PAT))).toBe(false);
  });

  test("a throwing index lookup inside the pass leaves the sync tick successful", async () => {
    for (const member of ["itemMetadata", "listChildItems"] as const) {
      const { ctx, warns } = setup();
      (ctx as unknown as Record<string, unknown>)[member] = () => {
        throw new Error(`${member} blew up`);
      };
      route([mrHit(9)], {
        reviewers: () => json([reviewer(1, "approved")]),
        discussions: () => json([{ id: "d", notes: [note(11)] }]),
      });
      const r = await sync(ctx, cursor());
      expect(r.cursor).toContain("nimbus-glab1:");
      expect(r.itemsDeleted).toBe(0);
      // Either the whole pass or just that merge request ended; never the tick.
      expect(warns.some((w) => w.includes("review pass") && w.includes(`${member} blew up`))).toBe(
        true,
      );
    }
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

const coveredMrs = (): number[] => [
  ...new Set(reviewCalls().map((c) => Number(/merge_requests\/(\d+)\//.exec(c.url)?.[1]))),
];

describe("the GitLab review pass: rotation", () => {
  test("with N tokens per pass, the MR after the first N is covered on the next pass", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setup(limiter);
    route([
      mrHit(9, "2026-11-03T00:00:00Z"),
      mrHit(8, "2026-11-02T00:00:00Z"),
      mrHit(7, "2026-11-01T00:00:00Z"),
    ]);
    // One token for the list, two for one merge request's reviewers and discussions.
    limiter.grant(3);
    const r1 = await sync(ctx, cursor());
    expect(coveredMrs()).toEqual([9]);

    h.calls = [];
    limiter.grant(3);
    const r2 = await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(coveredMrs()).toEqual([8]);

    h.calls = [];
    limiter.grant(3);
    const r3 = await sync(ctx, withCursor(r2.cursor, { reviewsAt: null }));
    expect(coveredMrs()).toEqual([7]);

    // Everyone has been fetched and nothing changed: the longest-unfetched (9) comes round again.
    h.calls = [];
    limiter.grant(3);
    await sync(ctx, withCursor(r3.cursor, { reviewsAt: null }));
    expect(coveredMrs()).toEqual([9]);
  });

  test("an MR whose /reviewers 404s still counts as fetched, so rotation moves on", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setup(limiter);
    route([mrHit(9, "2026-11-03T00:00:00Z"), mrHit(8, "2026-11-02T00:00:00Z")], {
      reviewers: () => status(404),
    });
    limiter.grant(3);
    const r1 = await sync(ctx, cursor());
    h.calls = [];
    limiter.grant(3);
    await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(coveredMrs()).toEqual([8]);
  });

  test("an MR whose fetch failed is not stamped, so it is retried first", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setup(limiter);
    route([mrHit(9, "2026-11-03T00:00:00Z"), mrHit(8, "2026-11-02T00:00:00Z")], {
      discussions: (n) => (n === 9 ? status(500) : json([])),
    });
    limiter.grant(20);
    const r1 = await sync(ctx, cursor());
    h.calls = [];
    limiter.grant(3);
    await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(coveredMrs()).toEqual([9]);
  });
});

describe("the snapshot interval", () => {
  test("the snapshot interval reaches the GitLab syncable", async () => {
    const sixMinutesAgo = Date.now() - 6 * 60_000;
    // 5 minutes: the last attempt 6 minutes ago is due. 240 minutes: it is not.
    const due = setup();
    route([mrHit(9)]);
    await createGitlabSyncable({ ...ENSURE_MCP, snapshotIntervalMinutes: () => 5 }).sync(
      due.ctx,
      cursor({ reviewsAt: sixMinutesAgo }),
    );
    expect(listCalls()).toHaveLength(1);

    h.calls = [];
    const notDue = setup();
    await createGitlabSyncable({ ...ENSURE_MCP, snapshotIntervalMinutes: () => 240 }).sync(
      notDue.ctx,
      cursor({ reviewsAt: sixMinutesAgo }),
    );
    expect(listCalls()).toHaveLength(0);
  });

  test("the production registration hands the interval to the GitLab syncable", async () => {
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
    const gitlab = out.find((s) => s.serviceId === "gitlab");
    const { ctx } = setup();
    route([mrHit(9)]);
    await gitlab?.sync(ctx, cursor({ reviewsAt: Date.now() - 6 * 60_000 }));
    expect(asked).toBeGreaterThan(0);
    // 240 minutes: not due, so the list was never asked for.
    expect(listCalls()).toHaveLength(0);
  });
});
