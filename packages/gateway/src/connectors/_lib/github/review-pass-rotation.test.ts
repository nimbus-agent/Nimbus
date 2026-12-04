import { describe, expect, test } from "bun:test";

import { createGithubSyncable } from "../../github-sync.ts";
import { decodeNimbusJsonCursorObject } from "../../nimbus-json-cursor.ts";
import {
  cursor,
  ENSURE_MCP,
  h,
  installStubbedFetch,
  json,
  PREFIX,
  perPassLimiter,
  prHit,
  reviewCalls,
  route,
  setupPassOnly,
  withCursor,
} from "./__fixtures__/review-pass-harness.ts";

/**
 * The review pass rotates through the open set: a budget that covers only a few pull requests per pass still
 * reaches every one over successive passes (`reviewPassOrder` in `../review-pass.ts`), and the pass's
 * bookkeeping errors stay inside the pass.
 */

installStubbedFetch();

/** The pull-request numbers the pass asked about, in first-request order. */
const coveredPrs = (): number[] => [
  ...new Set(reviewCalls().map((c) => Number(/\/(\d+)\/(reviews|comments)/.exec(c.url)?.[1]))),
];

/** A page whose `next` link always points at another page on the same origin. */
const endless = (url: string): Response => {
  const u = new URL(url);
  u.searchParams.set("page", String(Number(u.searchParams.get("page") ?? "1") + 1));
  return json([], { link: `<${u.toString()}>; rel="next"` });
};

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

  test("a page-capped PR is stamped, so the next PR still gets its turn on the next pass", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setupPassOnly(limiter);
    // PR 9 (newest) can never complete: every endpoint pages past the 5-page cap, 15 requests a pass.
    route([prHit(9, "2026-11-03T00:00:00Z"), prHit(8)], {
      reviews: (n, url) => (n === 9 ? endless(url) : json([])),
      inline: (n, url) => (n === 9 ? endless(url) : json([])),
      convo: (n, url) => (n === 9 ? endless(url) : json([])),
    });
    limiter.grant(15);
    const r1 = await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    expect(coveredPrs()).toEqual([9]);
    const t9 = (openPrsOf(r1.cursor) as unknown[][]).find((t) => t[1] === 9)?.[3];
    expect(typeof t9).toBe("number");

    h.calls = [];
    limiter.grant(15);
    await createGithubSyncable(ENSURE_MCP).sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(coveredPrs()[0]).toBe(8);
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
