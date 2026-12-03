import { describe, expect, test } from "bun:test";

import { ProviderRateLimiter } from "../../../sync/rate-limiter.ts";
import { createGithubSyncable } from "../../github-sync.ts";
import { decodeNimbusJsonCursorObject } from "../../nimbus-json-cursor.ts";
import {
  cursor,
  ENSURE_MCP,
  h,
  installStubbedFetch,
  PREFIX,
  prHit,
  reviewCalls,
  route,
  setup,
  withCursor,
} from "./__fixtures__/review-pass-harness.ts";

/**
 * The review pass rotates through the open set: a budget that covers only a few pull requests per pass still
 * reaches every one over successive passes (`reviewPassOrder` in `../review-pass.ts`), and the pass's
 * bookkeeping errors stay inside the pass.
 */

installStubbedFetch();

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

/**
 * `setup` with the GitHub side passes (PR detail enrichment, PR changed files) given no candidates: they run
 * before the review pass on every tick and would spend the per-pass tokens these tests count.
 */
function setupPassOnly(limiter: ProviderRateLimiter) {
  const s = setup(limiter);
  s.ctx.prEnrichCandidates = () => [];
  s.ctx.prFileCandidates = () => [];
  return s;
}

/** The pull-request numbers the pass asked about, in first-request order. */
const coveredPrs = (): number[] => [
  ...new Set(reviewCalls().map((c) => Number(/\/(\d+)\/(reviews|comments)/.exec(c.url)?.[1]))),
];

const openPrsOf = (raw: string | null): unknown =>
  decodeNimbusJsonCursorObject(raw, PREFIX)?.["openPrs"];

describe("review pass rotation", () => {
  test("with N tokens per pass, the PR after the first N is covered on the next pass", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setupPassOnly(limiter);
    // Three PRs, 9 newest; three tokens cover exactly one PR's three endpoints.
    route([
      prHit(9, "2026-11-03T00:00:00Z"),
      prHit(8, "2026-11-02T00:00:00Z"),
      prHit(7, "2026-11-01T00:00:00Z"),
    ]);
    limiter.grant(3);
    const r1 = await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    // 8 got no token: the pass stops at that tryAcquire miss, before any request for it.
    expect(coveredPrs()).toEqual([9]);

    h.calls = [];
    limiter.grant(3);
    const r2 = await createGithubSyncable(ENSURE_MCP).sync(
      ctx,
      withCursor(r1.cursor, { reviewsAt: null }),
    );
    expect(coveredPrs()[0]).toBe(8);

    h.calls = [];
    limiter.grant(3);
    await createGithubSyncable(ENSURE_MCP).sync(ctx, withCursor(r2.cursor, { reviewsAt: null }));
    expect(coveredPrs()[0]).toBe(7);
  });

  test("an unchanged PR fetched long ago is refreshed before one fetched recently", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setupPassOnly(limiter);
    route([prHit(9, "2026-11-03T00:00:00Z"), prHit(8, "2026-11-02T00:00:00Z")]);
    limiter.grant(100);
    const r1 = await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    expect(coveredPrs()).toEqual([9, 8]);
    // Both fully fetched; both unchanged since. PR 8 (older by updated time) was fetched long ago, PR 9
    // (newer) recently: 8 comes first. Tuples are [repo, number, updatedAtMs, fetchedAtMs].
    const updated9 = Date.parse("2026-11-03T00:00:00Z");
    const updated8 = Date.parse("2026-11-02T00:00:00Z");
    const c = withCursor(r1.cursor, {
      reviewsAt: null,
      snapAt: Date.now(),
      openPrs: [
        ["o/r", 9, updated9, Date.now() - 60_000],
        ["o/r", 8, updated8, updated8 + 1],
      ],
    });
    h.calls = [];
    limiter.grant(3);
    await createGithubSyncable(ENSURE_MCP).sync(ctx, c);
    expect(coveredPrs()[0]).toBe(8);
  });

  test("a PR's fetchedAtMs is stamped only by a complete fetch", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setupPassOnly(limiter);
    route([prHit(9)], {
      convo: (_n, url) =>
        new Response("[]", {
          status: 200,
          headers: {
            link: `<${new URL(url).origin}/repos/o/r/issues/9/comments?page=2>; rel="next"`,
          },
        }),
    });
    limiter.grant(100);
    const r1 = await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    expect(openPrsOf(r1.cursor)).toEqual([["o/r", 9, Date.parse("2026-11-02T00:00:00Z"), null]]);
    route([prHit(9)]);
    limiter.grant(100);
    const r2 = await createGithubSyncable(ENSURE_MCP).sync(
      ctx,
      withCursor(r1.cursor, { reviewsAt: null }),
    );
    const t = (openPrsOf(r2.cursor) as unknown[][])[0]?.[3];
    expect(typeof t).toBe("number");
  });

  test("an old cursor's three-element tuples still decode, and a bad fetchedAtMs counts as never fetched", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setupPassOnly(limiter);
    route([prHit(9), prHit(8, "2026-11-01T00:00:00Z")]);
    limiter.grant(100);
    const r1 = await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    const u9 = Date.parse("2026-11-02T00:00:00Z");
    const u8 = Date.parse("2026-11-01T00:00:00Z");
    // 9 was fetched just now; 8's fourth element is not a time, so it counts as never fetched.
    for (const tuple8 of [
      ["o/r", 8, u8, "yesterday"],
      ["o/r", 8, u8], // the shape before fetchedAtMs existed
    ]) {
      h.calls = [];
      limiter.grant(3);
      await createGithubSyncable(ENSURE_MCP).sync(
        ctx,
        withCursor(r1.cursor, {
          reviewsAt: null,
          snapAt: Date.now(),
          openPrs: [["o/r", 9, u9, Date.now()], tuple8],
        }),
      );
      expect(coveredPrs()[0]).toBe(8);
    }
  });

  test("an itemExists that throws leaves the sync tick successful", async () => {
    const limiter = perPassLimiter();
    const { ctx, warns } = setupPassOnly(limiter);
    route([prHit(9)]);
    limiter.grant(100);
    ctx.itemExists = () => {
      throw new Error("index unavailable");
    };
    const r = await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    expect(r.cursor).toContain(PREFIX);
    expect(reviewCalls()).toHaveLength(0);
    expect(warns.some((w) => w.includes("review pass ended early"))).toBe(true);
  });
});
