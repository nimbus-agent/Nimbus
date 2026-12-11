import { describe, expect, test } from "bun:test";

import { itemPrimaryKey } from "../../../index/item-key.ts";
import { createGithubSyncable } from "../../github-sync.ts";
import { decodeNimbusJsonCursorObject } from "../../nimbus-json-cursor.ts";
import { REVIEW_PASS_LIMITS } from "../review-pass.ts";
import {
  child,
  cursor,
  ENSURE_MCP,
  installStubbedFetch,
  json,
  PREFIX,
  perPassLimiter,
  plentifulLimiter,
  prHit,
  reviewCalls,
  route,
  setupPassOnly,
  withCursor,
} from "./__fixtures__/review-pass-harness.ts";
import { runGithubReviewPass } from "./review-pass.ts";

/**
 * Where a pass stops, and what it stamps when it does: the 60-request cap on its own, a `tryAcquire` miss
 * after some spend, a budget stop partway through one pull request, and the 90 s pass deadline.
 */

installStubbedFetch();

const API = "https://api.github.com";

/** `[number, fetchedAtMs]` per pull request in the returned cursor's open set. */
const stamps = (raw: string | null): Array<[unknown, unknown]> =>
  ((decodeNimbusJsonCursorObject(raw, PREFIX)?.["openPrs"] as unknown[][] | undefined) ?? []).map(
    (t) => [t[1], t[3]],
  );

const reviewsAtOf = (raw: string | null): unknown =>
  decodeNimbusJsonCursorObject(raw, PREFIX)?.["reviewsAt"];

/** A page whose `next` link always points at another page on the same origin. */
const endless = (url: string): Response => {
  const u = new URL(url);
  u.searchParams.set("page", String(Number(u.searchParams.get("page") ?? "1") + 1));
  return json([], { link: `<${u.toString()}>; rel="next"` });
};

describe("review pass budget stops", () => {
  test("the 60-request cap ends a pass of 5 page-capped PRs, under the 20-PR cap", async () => {
    const { ctx } = setupPassOnly(plentifulLimiter());
    const prs = [9, 8, 7, 6, 5].map((n, i) => prHit(n, `2026-11-0${String(9 - i)}T00:00:00Z`));
    route(prs, {
      reviews: (_n, u) => endless(u),
      inline: (_n, u) => endless(u),
      convo: (_n, u) => endless(u),
    });
    expect(prs.length).toBeLessThan(REVIEW_PASS_LIMITS.prs);
    const r = await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    // 3 endpoints x 5 pages = 15 a PR: four PRs spend exactly 60, the fifth gets no request.
    expect(reviewCalls()).toHaveLength(REVIEW_PASS_LIMITS.requests);
    const s = new Map(stamps(r.cursor));
    for (const n of [9, 8, 7, 6]) expect(typeof s.get(n)).toBe("number");
    expect(s.get(5)).toBeNull();
  });

  test("a tryAcquire miss after some spend stamps the PRs before it and not the one it hit", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setupPassOnly(limiter);
    route([prHit(9, "2026-11-03T00:00:00Z"), prHit(8), prHit(7, "2026-11-01T00:00:00Z")]);
    limiter.grant(4); // PR 9's three requests, then one of PR 8's
    const r = await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    expect(reviewCalls()).toHaveLength(4);
    const s = new Map(stamps(r.cursor));
    expect(typeof s.get(9)).toBe("number");
    expect(s.get(8)).toBeNull();
    expect(s.get(7)).toBeNull();
    expect(typeof reviewsAtOf(r.cursor)).toBe("number");
  });

  test("a budget stop partway through one PR does not stamp it, and the next pass visits it first", async () => {
    const limiter = perPassLimiter();
    const { ctx } = setupPassOnly(limiter);
    route([prHit(9, "2026-11-03T00:00:00Z"), prHit(8)]);
    limiter.grant(2);
    const r1 = await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    expect(new Map(stamps(r1.cursor)).get(9)).toBeNull();
    limiter.grant(3);
    const r2 = await createGithubSyncable(ENSURE_MCP).sync(
      ctx,
      withCursor(r1.cursor, { reviewsAt: null }),
    );
    expect(typeof new Map(stamps(r2.cursor)).get(9)).toBe("number");
  });

  test("the pass deadline aborts a slow request: no stamp, no reconcile, and the pass ends cleanly", async () => {
    const { db, ctx, warns } = setupPassOnly(plentifulLimiter());
    for (const n of [9, 8]) {
      ctx.upsertItem({
        service: "github",
        type: "pr",
        externalId: `o/r#${String(n)}`,
        title: "pr",
        body: "",
        url: null,
        canonicalUrl: null,
        modifiedAt: 1,
        authorId: null,
        metadata: {},
        pinned: false,
        syncedAt: 1,
      });
    }
    // A stored comment the aborted pass never saw: it must survive (no reconcile).
    ctx.upsertItem({
      service: "github",
      type: "review_comment",
      externalId: "o/r#9#comment-1",
      title: "c",
      body: "",
      url: null,
      canonicalUrl: null,
      modifiedAt: 1,
      authorId: null,
      metadata: {},
      parentItemId: itemPrimaryKey("github", "o/r#9"),
      pinned: false,
      syncedAt: 1,
    });
    let calls = 0;
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
      calls += 1;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
    }) as unknown as typeof fetch;
    const started = Date.now();
    const out = await runGithubReviewPass(ctx, {
      pat: "pat-secret-value",
      restRoot: API,
      freshOpenPrs: [
        { repo: "o/r", number: 9, updatedAtMs: 2, fetchedAtMs: null },
        { repo: "o/r", number: 8, updatedAtMs: 1, fetchedAtMs: null },
      ],
      storedOpenPrs: null,
      prevReviewsAt: null,
      intervalMs: 60_000,
      deadlineMs: 50,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(calls).toBe(1);
    expect(out.openPrs?.map((p) => p.fetchedAtMs)).toEqual([null, null]);
    expect(child(db, "o/r#9#comment-1")).not.toBeNull();
    expect(warns.some((w) => w.includes("ended early"))).toBe(false);
  }, 10_000);
});
