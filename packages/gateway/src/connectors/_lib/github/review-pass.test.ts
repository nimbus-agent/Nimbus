import { describe, expect, test } from "bun:test";

import { ProviderRateLimiter } from "../../../sync/rate-limiter.ts";
import type { SyncContext } from "../../../sync/types.ts";
import { createGithubSyncable } from "../../github-sync.ts";
import { decodeNimbusJsonCursorObject } from "../../nimbus-json-cursor.ts";
import {
  child,
  cursor,
  ENSURE_MCP,
  h,
  installStubbedFetch,
  json,
  metaOf,
  PREFIX,
  plentifulLimiter,
  prHit,
  rateLimited,
  review,
  reviewCalls,
  route,
  setup,
  withCursor,
} from "./__fixtures__/review-pass-harness.ts";
import { decodeGithubOpenPrs } from "./review-pass.ts";

/**
 * The GitHub review pass (Phase 8.5 slice 3, "Reviews you receive"), driven through the real syncable with
 * a stubbed `fetch` (`__fixtures__/review-pass-harness.ts`).
 */

installStubbedFetch();

describe("the GitHub review pass", () => {
  test("received reviews are indexed as review rows under their pull request", async () => {
    const { db, ctx } = setup();
    route([prHit(9)], {
      reviews: () => json([review(1, "CHANGES_REQUESTED"), review(2, "APPROVED", "bob")]),
    });
    await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    const r = child(db, "o/r#9#review-1");
    expect(r?.type).toBe("review");
    expect(r?.parent_item_id).toBe("github:o/r#9");
    expect(r?.resolve_key).toBeNull();
    expect(r?.modified_at).toBe(Date.parse("2026-11-03T10:00:00Z"));
    expect(r?.author_id).not.toBeNull();
    expect(metaOf(r)).toEqual({
      repo: "o/r",
      pr_number: 9,
      review_id: 1,
      state: "CHANGES_REQUESTED",
      author_name: "alice",
    });
    expect(metaOf(child(db, "o/r#9#review-2"))["state"]).toBe("APPROVED");
    expect(child(db, "o/r#9#review-2")?.author_id).not.toBe(r?.author_id);
    // Every request of the pass is a GET that refuses to follow a redirect on its own.
    expect(reviewCalls()).toHaveLength(3);
    for (const c of reviewCalls()) {
      expect(c.method).toBe("GET");
      expect(c.redirect).toBe("manual");
    }
  });

  test("a PENDING review is skipped", async () => {
    const { db, ctx } = setup();
    route([prHit(9)], {
      reviews: () =>
        json([review(1, "COMMENTED"), review(2, "PENDING", "alice", { submitted_at: null })]),
    });
    await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    expect(child(db, "o/r#9#review-1")).not.toBeNull();
    expect(child(db, "o/r#9#review-2")).toBeNull();
  });

  test("line comments and conversation comments become review_comment rows", async () => {
    const { db, ctx } = setup();
    route([prHit(9)], {
      inline: () =>
        json([
          {
            id: 11,
            body: "rename this",
            path: "src/a.ts",
            line: 42,
            original_line: 40,
            pull_request_review_id: 1,
            html_url: "https://github.com/o/r/pull/9#discussion_r11",
            created_at: "2026-11-03T10:00:00Z",
            updated_at: "2026-11-03T11:00:00Z",
            user: { login: "alice" },
          },
          {
            id: 12,
            body: "agreed",
            path: "src/a.ts",
            line: 42,
            in_reply_to_id: 11,
            pull_request_review_id: 2,
            html_url: "https://github.com/o/r/pull/9#discussion_r12",
            created_at: "2026-11-03T12:00:00Z",
            user: { login: "bob" },
          },
        ]),
      convo: () =>
        json([
          {
            id: 21,
            body: "ci is red",
            html_url: "https://github.com/o/r/pull/9#issuecomment-21",
            created_at: "2026-11-04T09:00:00Z",
            user: { login: "ci-bot" },
          },
        ]),
    });
    await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    const a = child(db, "o/r#9#comment-11");
    expect(a?.type).toBe("review_comment");
    expect(a?.parent_item_id).toBe("github:o/r#9");
    expect(a?.resolve_key).toBeNull();
    expect(a?.body_preview).toContain("rename this");
    expect(a?.modified_at).toBe(Date.parse("2026-11-03T11:00:00Z"));
    expect(metaOf(a)).toEqual({
      repo: "o/r",
      number: 9,
      comment_id: 11,
      kind: "inline",
      path: "src/a.ts",
      line: 42,
      review_id: 1,
      author_name: "alice",
    });
    expect(metaOf(child(db, "o/r#9#comment-12"))).toMatchObject({
      kind: "inline",
      in_reply_to: 11,
      review_id: 2,
      author_name: "bob",
    });
    expect(metaOf(child(db, "o/r#9#comment-21"))).toEqual({
      repo: "o/r",
      number: 9,
      comment_id: 21,
      kind: "conversation",
      author_name: "ci-bot",
    });
  });

  test("an outdated line comment falls back to original_line", async () => {
    const { db, ctx } = setup();
    route([prHit(9)], {
      inline: () =>
        json([
          {
            id: 13,
            body: "x",
            path: "src/b.ts",
            line: null,
            original_line: 7,
            user: { login: "a" },
          },
        ]),
    });
    await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    expect(metaOf(child(db, "o/r#9#comment-13"))["line"]).toBe(7);
  });

  test("a file-level comment keeps its path and carries no line", async () => {
    const { db, ctx } = setup();
    // GitHub reports line 1 (and original_line 1) for a comment on a whole file; that is not a
    // line anyone commented on, so a reader would anchor the comment to the file's first line.
    route([prHit(9)], {
      inline: () =>
        json([
          {
            id: 14,
            body: "x",
            path: "src/c.ts",
            subject_type: "file",
            line: 1,
            original_line: 1,
            user: { login: "a" },
          },
        ]),
    });
    await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    const meta = metaOf(child(db, "o/r#9#comment-14"));
    expect(meta["path"]).toBe("src/c.ts");
    expect(Object.hasOwn(meta, "line")).toBe(false);
  });

  test("the pass covers at most 20 open pull requests, most recently updated first", async () => {
    const { ctx } = setup();
    // 25 PRs, numbered 1..25, with PR n updated n minutes after the epoch below; the search order is
    // scrambled so the pass must sort on updated_at itself.
    const prs = Array.from({ length: 25 }, (_, i) => {
      const n = ((i * 7) % 25) + 1;
      return prHit(n, new Date(Date.UTC(2026, 10, 1) + n * 60_000).toISOString());
    });
    route(prs);
    await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    const covered = [
      ...new Set(reviewCalls().map((c) => Number(/\/(\d+)\/(reviews|comments)/.exec(c.url)?.[1]))),
    ];
    expect(covered).toEqual(Array.from({ length: 20 }, (_, i) => 25 - i));
    expect(reviewCalls()).toHaveLength(60);
  });

  test("a sync the owner forced runs the snapshot searches and the pass inside their interval", async () => {
    const first = setup();
    route([prHit(9)]);
    const r1 = await createGithubSyncable(ENSURE_MCP).sync(first.ctx, cursor());
    expect(reviewCalls()).toHaveLength(3);

    // Inside the interval, a scheduled run skips both; a forced one (a new pull request, a reply
    // the owner is waiting on) searches again and visits the pull request again.
    h.calls = [];
    route([prHit(9), prHit(10)]);
    const forced = { ...first.ctx, forced: true } as SyncContext;
    await createGithubSyncable(ENSURE_MCP).sync(forced, r1.cursor);
    expect(h.calls.filter((c) => c.url.includes("/search/issues")).length).toBeGreaterThan(0);
    expect(reviewCalls()).toHaveLength(6);
  });

  test("the pass runs at most once per snapshot interval, independent of the snapshot searches' rate limit", async () => {
    const first = setup();
    route([prHit(9)]);
    const r1 = await createGithubSyncable(ENSURE_MCP).sync(first.ctx, cursor());
    expect(reviewCalls()).toHaveLength(3);
    expect(typeof decodeNimbusJsonCursorObject(r1.cursor, PREFIX)?.["reviewsAt"]).toBe("number");

    // Inside the interval: no review request.
    h.calls = [];
    const r2 = await createGithubSyncable(ENSURE_MCP).sync(first.ctx, r1.cursor);
    expect(reviewCalls()).toHaveLength(0);

    // Both due, but the first snapshot search is rate limited: the snapshot stops, the limiter is
    // penalised, and the pass cannot start this tick, so it does not stamp an attempt.
    h.calls = [];
    first.ctx.rateLimiter = new ProviderRateLimiter();
    route([prHit(9)]);
    h.handler = (
      (prev) => (url: string) =>
        url.includes("/search/issues") ? rateLimited() : prev(url)
    )(h.handler);
    const r3 = await createGithubSyncable(ENSURE_MCP).sync(
      first.ctx,
      withCursor(r2.cursor, { snapAt: null, reviewsAt: null }),
    );
    expect(h.calls.filter((c) => c.url.includes("/search/issues"))).toHaveLength(1);
    expect(reviewCalls()).toHaveLength(0);
    const rec3 = decodeNimbusJsonCursorObject(r3.cursor, PREFIX);
    expect(rec3?.["reviewsAt"]).toBeUndefined();
    expect(typeof rec3?.["snapAt"]).toBe("number");

    // The next tick (the penalty over): the snapshot is not due, but the pass is, and it runs on the
    // open set the cursor kept from the last authored_open search.
    h.calls = [];
    route([prHit(9)]);
    first.ctx.rateLimiter = plentifulLimiter();
    const r4 = await createGithubSyncable(ENSURE_MCP).sync(first.ctx, r3.cursor);
    expect(h.calls.filter((c) => c.url.includes("/search/issues"))).toHaveLength(0);
    expect(reviewCalls()).toHaveLength(3);
    expect(typeof decodeNimbusJsonCursorObject(r4.cursor, PREFIX)?.["reviewsAt"]).toBe("number");
  });

  test("a full fetch reconciles a deleted comment; a truncated fetch keeps it", async () => {
    const { db, ctx } = setup();
    const c = (id: number) => ({ id, body: `c${String(id)}`, user: { login: "alice" } });
    route([prHit(9)], { convo: () => json([c(21), c(22)]) });
    const r1 = await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    expect(child(db, "o/r#9#comment-22")).not.toBeNull();

    // Comment 22 is gone upstream, but the conversation endpoint keeps answering with a next page,
    // so the fetch stops on the page cap: truncated, nothing is deleted.
    h.calls = [];
    route([prHit(9)], {
      convo: (_n, url) =>
        json([c(21)], {
          link: `<${new URL(url).origin}/repos/o/r/issues/9/comments?page=2>; rel="next"`,
        }),
    });
    const r2 = await createGithubSyncable(ENSURE_MCP).sync(
      ctx,
      withCursor(r1.cursor, { reviewsAt: null }),
    );
    expect(reviewCalls().filter((x) => x.url.includes("/issues/9/comments"))).toHaveLength(5);
    expect(child(db, "o/r#9#comment-22")).not.toBeNull();

    // An off-origin next link is truncation too.
    route([prHit(9)], {
      convo: () =>
        json([c(21)], {
          link: '<https://evil.example/repos/o/r/issues/9/comments?page=2>; rel="next"',
        }),
    });
    h.calls = [];
    const r3 = await createGithubSyncable(ENSURE_MCP).sync(
      ctx,
      withCursor(r2.cursor, { reviewsAt: null }),
    );
    expect(h.calls.some((x) => new URL(x.url).hostname === "evil.example")).toBe(false);
    expect(child(db, "o/r#9#comment-22")).not.toBeNull();

    // A full fetch without it deletes it; the PR row itself stays.
    route([prHit(9)], { convo: () => json([c(21)]) });
    await createGithubSyncable(ENSURE_MCP).sync(ctx, withCursor(r3.cursor, { reviewsAt: null }));
    expect(child(db, "o/r#9#comment-22")).toBeNull();
    expect(child(db, "o/r#9#comment-21")).not.toBeNull();
    expect(child(db, "o/r#9")).not.toBeNull();
  });

  test("a rate-limited pass stops without failing the sync tick", async () => {
    const { db, ctx, warns } = setup();
    route([prHit(9), prHit(8, "2026-11-01T00:00:00Z")], {
      reviews: (n) => (n === 9 ? json([review(1, "APPROVED")]) : rateLimited()),
    });
    const r = await createGithubSyncable(ENSURE_MCP).sync(ctx, cursor());
    expect(r.cursor).toContain(PREFIX);
    expect(child(db, "o/r#9#review-1")).not.toBeNull();
    // PR 8 stopped at its first request; nothing after it was asked for.
    expect(reviewCalls().filter((c) => c.url.includes("/8/"))).toHaveLength(1);
    expect(warns.some((w) => w.includes("review pass ended early"))).toBe(true);
    expect(warns.some((w) => w.includes("pat-secret-value"))).toBe(false);
  });
});

describe("the stored open set", () => {
  test("an entry that could not name a pull request is dropped before any request is built", () => {
    const open = decodeGithubOpenPrs([
      "not a tuple",
      ["o/r/../../user", 1, 5, null],
      ["o/r?per_page=1", 1, 5, null],
      [7, 1, 5, null],
      ["o/r", 0, 5, null],
      ["o/r", "2", 5, null],
      ["o/r", 3, "yesterday", null],
      ["o/r", 1.5, 5, null],
      ["o/r", 4, 5, "never"],
    ]);
    expect(open).toEqual([{ repo: "o/r", number: 4, updatedAtMs: 5, fetchedAtMs: null }]);
  });
});
