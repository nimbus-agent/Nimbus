import { afterEach, describe, expect, test } from "bun:test";

import { resolveItemByUrl } from "../../../index/resolve-by-url.ts";
import { ProviderRateLimiter } from "../../../sync/rate-limiter.ts";
import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  silentSyncContextExtras,
  syncTestContext,
} from "../../connector-sync-test-helpers.ts";
import { createGithubSyncable, processEvent } from "../../github-sync.ts";
import { encodeNimbusJsonCursor } from "../../nimbus-json-cursor.ts";
import { upsertReview } from "./reviews.ts";

/** The events feed's `review` rows (the owner's own reviews) after slice 3: author name and parent. */

const REVIEW_URL = "https://github.com/acme/app/pull/1#pullrequestreview-500";

function reviewEvent(): Record<string, unknown> {
  return {
    type: "PullRequestReviewEvent",
    repo: { full_name: "acme/app" },
    payload: {
      action: "created",
      review: {
        id: 500,
        state: "COMMENTED",
        body: "a nit",
        html_url: REVIEW_URL,
        submitted_at: "2026-11-03T10:00:00Z",
        user: { login: "octo" },
      },
      pull_request: {
        number: 1,
        title: "Add rate limiter",
        html_url: "https://github.com/acme/app/pull/1",
        user: { login: "octo" },
        state: "open",
      },
    },
  };
}

type Row = { resolve_key: string | null; parent_item_id: string | null; metadata: string };

function reviewRow(db: ReturnType<typeof createMemoryIndexDb>): Row | null {
  return db
    .query(
      "SELECT resolve_key, parent_item_id, metadata FROM item WHERE id = 'github:acme/app#1#review-500'",
    )
    .get() as Row | null;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("events-feed reviews", () => {
  test("an events-feed review gets author_name and its parent, and keeps resolve_key NULL", () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "github");
    expect(processEvent(ctx, reviewEvent(), Date.now())).toBe(true);
    const r = reviewRow(db);
    expect(r?.parent_item_id).toBe("github:acme/app#1");
    expect(r?.resolve_key).toBeNull();
    expect(JSON.parse(r?.metadata ?? "{}")).toEqual({
      repo: "acme/app",
      pr_number: 1,
      review_id: 500,
      state: "COMMENTED",
      author_name: "octo",
    });
    // A second delivery of the same event changes nothing about the link.
    processEvent(ctx, reviewEvent(), Date.now());
    expect(reviewRow(db)?.parent_item_id).toBe("github:acme/app#1");
    expect(reviewRow(db)?.resolve_key).toBeNull();
    db.close();
  });

  test("a lone review, written by the real upsertReview, never resolves as its pull request", () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "github");
    const payload = reviewEvent()["payload"] as { review: Record<string, unknown> };
    expect(upsertReview(ctx, "acme/app", payload.review, 1, Date.now())).toBe(true);
    const res = resolveItemByUrl(db, REVIEW_URL);
    expect(res.found).toBe(false);
    if (!res.found) expect(res.reason).toBe("not_indexed");
    db.close();
  });

  test("a PENDING review from the feed is not written", () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({}), "github");
    expect(upsertReview(ctx, "acme/app", { id: 9, state: "PENDING" }, 1, Date.now())).toBe(false);
    expect(db.query("SELECT 1 FROM item WHERE type = 'review'").get()).toBeNull();
    db.close();
  });

  test("a review the owner wrote, fetched by both the events feed and the pass, stays one row and keeps its parent", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({ "github.pat": "pat" });
    const limiter = new ProviderRateLimiter();
    limiter.acquire = async () => {};
    limiter.tryAcquire = async () => true;
    const ctx = {
      db,
      vault,
      ...silentSyncContextExtras(),
      rateLimiter: limiter,
      ...boundTestCapabilities(db, vault, "github"),
    } as unknown as Parameters<ReturnType<typeof createGithubSyncable>["sync"]>[0];
    const ev = reviewEvent();
    const pr = (ev["payload"] as { pull_request: Record<string, unknown> }).pull_request;
    const ownReview = (ev["payload"] as { review: Record<string, unknown> }).review;
    globalThis.fetch = ((input: unknown) => {
      const u = new URL(String(input));
      const ok = (b: unknown) => Promise.resolve(new Response(JSON.stringify(b), { status: 200 }));
      if (u.pathname.endsWith("/events")) return ok([ev]);
      if (u.pathname === "/search/issues") {
        const authored = u.searchParams.get("q") === "is:open is:pr author:@me";
        const hit = {
          ...pr,
          repository_url: "https://api.github.com/repos/acme/app",
          updated_at: "2026-11-03T11:00:00Z",
          pull_request: { url: "x" },
        };
        return ok({ total_count: authored ? 1 : 0, items: authored ? [hit] : [] });
      }
      if (u.pathname === "/repos/acme/app/pulls/1/reviews") return ok([ownReview]);
      return ok([]);
    }) as unknown as typeof fetch;
    await createGithubSyncable({ ensureGithubMcpRunning: async () => {} }).sync(
      ctx,
      encodeNimbusJsonCursor("nimbus-ghub1:", { etag: null, login: "octo" }),
    );
    const rows = db
      .query("SELECT id, parent_item_id FROM item WHERE type = 'review'")
      .all() as Array<{ id: string; parent_item_id: string | null }>;
    expect(rows).toEqual([
      { id: "github:acme/app#1#review-500", parent_item_id: "github:acme/app#1" },
    ]);
    // The feed re-upserting it later keeps the parent (COALESCE) and stays keyless.
    processEvent(ctx, ev, Date.now());
    expect(reviewRow(db)?.parent_item_id).toBe("github:acme/app#1");
    expect(reviewRow(db)?.resolve_key).toBeNull();
    db.close();
  });
});
