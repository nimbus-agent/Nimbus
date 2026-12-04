import { describe, expect, test } from "bun:test";

import { laneReviewedPrs } from "../../../agents/_lib/negotiate/lanes-prs.ts";
import { selectActivePrs, selectReviews } from "../../../agents/standup-queries.ts";
import { createGitlabSyncable } from "../../gitlab-sync.ts";
import { decodeNimbusJsonCursorObject } from "../../nimbus-json-cursor.ts";
import {
  child,
  cursor,
  ENSURE_MCP,
  h,
  installStubbedFetch,
  json,
  metaOf,
  mrHit,
  note,
  PAT,
  PREFIX,
  reviewCalls,
  reviewer,
  route,
  setup,
  status,
  withCursor,
} from "./__fixtures__/review-pass-harness.ts";
import { decodeGitlabCursor } from "./cursor.ts";
import { upsertFromMergeRequestEvent } from "./events.ts";

/**
 * The GitLab review pass (Phase 8.5 slice 3, "Reviews you receive"), driven through the real syncable with
 * a stubbed `fetch` (`__fixtures__/review-pass-harness.ts`).
 */

installStubbedFetch();

const sync = (ctx: ReturnType<typeof setup>["ctx"], cur: string | null) =>
  createGitlabSyncable(ENSURE_MCP).sync(ctx, cur);

describe("the GitLab review pass: merge requests", () => {
  test("open authored MRs are listed by updated_at and upserted as pr rows keeping stored fields", async () => {
    const { db, ctx } = setup();
    // The events feed knew g/p!9 and its branch; the list payload carries neither source_branch nor created_at.
    upsertFromMergeRequestEvent({
      ctx,
      pathWithNamespace: "g/p",
      iid: 9,
      title: "old title",
      actionName: "opened",
      createdAt: "2026-10-01T00:00:00Z",
      now: Date.now(),
      webOrigin: "https://gitlab.com",
      authorUsername: "owner",
      authorName: "The Owner",
      mr: { state: "opened", createdAt: "2026-10-01T00:00:00Z", sourceBranch: "feat/stored" },
    });
    const bare = { ...mrHit(9, "2026-11-03T00:00:00Z") } as Record<string, unknown>;
    delete bare["created_at"];
    route([mrHit(7, "2026-11-01T00:00:00Z"), bare, mrHit(8, "2026-11-02T00:00:00Z", "g/other")]);
    await sync(ctx, cursor());

    const list = h.calls.find((c) => new URL(c.url).pathname === "/api/v4/merge_requests");
    const q = new URL(list?.url ?? "").searchParams;
    expect(q.get("scope")).toBe("created_by_me");
    expect(q.get("state")).toBe("opened");
    expect(q.get("order_by")).toBe("updated_at");
    expect(q.get("sort")).toBe("desc");
    expect(list?.method).toBe("GET");
    expect(list?.redirect).toBe("manual");
    expect(list?.token).toBe(PAT);

    const nine = child(db, "g/p!9");
    expect(nine?.type).toBe("pr");
    expect(nine?.parent_item_id).toBeNull();
    expect(metaOf(nine)).toMatchObject({
      branch: "feat/stored",
      opened_at_ms: Date.parse("2026-10-01T00:00:00Z"),
      repo: "g/p",
      number: 9,
    });
    expect(child(db, "g/p!7")?.type).toBe("pr");
    expect(child(db, "g/other!8")?.type).toBe("pr");

    // Newest first: the pass visits 9, then 8, then 7.
    const visited = [
      ...new Set(
        reviewCalls().map((c) => {
          const parts = new URL(c.url).pathname.split("/");
          return `${decodeURIComponent(parts[4] ?? "")}!${parts[6] ?? ""}`;
        }),
      ),
    ];
    expect(visited).toEqual(["g/p!9", "g/other!8", "g/p!7"]);
  });

  test("an old cursor without the pass's fields still decodes, and a new one round-trips", async () => {
    const old = decodeGitlabCursor(cursor());
    expect(old).toMatchObject({ v: 2, page: 1 });
    expect(old?.reviewsAt).toBeUndefined();
    expect(old?.openMrs).toBeUndefined();

    const { ctx } = setup();
    route([mrHit(9)]);
    const r = await sync(ctx, cursor());
    const rec = decodeNimbusJsonCursorObject(r.cursor, PREFIX);
    expect(typeof rec?.["reviewsAt"]).toBe("number");
    expect(decodeGitlabCursor(r.cursor)?.openMrs).toEqual([
      {
        path: "g/p",
        iid: 9,
        updatedAtMs: Date.parse("2026-11-02T00:00:00Z"),
        fetchedAtMs: expect.any(Number),
      },
    ]);
  });
});

describe("the GitLab review pass: verdicts", () => {
  test("review_state maps to reviewer_state rows; unreviewed and review_started are skipped", async () => {
    const { db, ctx } = setup();
    route([mrHit(9)], {
      reviewers: () =>
        json([
          reviewer(1, "approved", "a"),
          reviewer(2, "requested_changes", "b"),
          reviewer(3, "reviewed", "c"),
          reviewer(4, "unreviewed", "d"),
          reviewer(5, "review_started", "e"),
        ]),
    });
    await sync(ctx, cursor());
    const state = (id: number) => metaOf(child(db, `g/p!9#reviewer-${String(id)}`))["state"];
    expect(state(1)).toBe("approved");
    expect(state(2)).toBe("changes_requested");
    expect(state(3)).toBe("commented");
    expect(child(db, "g/p!9#reviewer-4")).toBeNull();
    expect(child(db, "g/p!9#reviewer-5")).toBeNull();
    const r = child(db, "g/p!9#reviewer-1");
    expect(r?.type).toBe("reviewer_state");
    expect(r?.parent_item_id).toBe("gitlab:g/p!9");
    expect(r?.resolve_key).toBeNull();
    expect(r?.author_id).not.toBeNull();
  });

  test("a reviewer_state row keeps its modifiedAt until the state changes", async () => {
    const { db, ctx } = setup();
    route([mrHit(9)], { reviewers: () => json([reviewer(1, "approved")]) });
    const r1 = await sync(ctx, cursor());
    db.query("UPDATE item SET modified_at = 12345 WHERE external_id = 'g/p!9#reviewer-1'").run();

    // Same state, a later pass: the time the pass first saw it stands.
    const r2 = await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(child(db, "g/p!9#reviewer-1")?.modified_at).toBe(12345);

    // A new state is a new time.
    route([mrHit(9)], { reviewers: () => json([reviewer(1, "requested_changes")]) });
    await sync(ctx, withCursor(r2.cursor, { reviewsAt: null }));
    const row = child(db, "g/p!9#reviewer-1");
    expect(metaOf(row)["state"]).toBe("changes_requested");
    expect(row?.modified_at).toBeGreaterThan(12345);
  });

  test("a 404 from /reviewers records no verdicts, still indexes comments, and keeps stored verdicts", async () => {
    const { db, ctx } = setup();
    route([mrHit(9)], {
      reviewers: () => json([reviewer(1, "approved")]),
      discussions: () => json([{ id: "d1", notes: [note(11), note(12)] }]),
    });
    const r1 = await sync(ctx, cursor());
    expect(child(db, "g/p!9#reviewer-1")).not.toBeNull();

    // The server loses the endpoint (or never had it): comments flow and reconcile, verdicts are untouched.
    route([mrHit(9)], {
      reviewers: () => status(404),
      discussions: () => json([{ id: "d1", notes: [note(11)] }]),
    });
    await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(child(db, "g/p!9#reviewer-1")).not.toBeNull();
    expect(child(db, "g/p!9#comment-11")).not.toBeNull();
    expect(child(db, "g/p!9#comment-12")).toBeNull();

    // And on a fresh index it records no verdicts at all.
    const fresh = setup();
    route([mrHit(9)], {
      reviewers: () => status(404),
      discussions: () => json([{ id: "d1", notes: [note(11)] }]),
    });
    await sync(fresh.ctx, cursor());
    expect(
      fresh.db.query("SELECT COUNT(*) AS n FROM item WHERE type = 'reviewer_state'").get(),
    ).toEqual({ n: 0 });
    expect(child(fresh.db, "g/p!9#comment-11")).not.toBeNull();
  });

  test("reviewer_state metadata has number, not pr_number, so syncReviewGraph emits nothing", async () => {
    const { db, ctx } = setup();
    route([mrHit(9)], { reviewers: () => json([reviewer(1, "approved")]) });
    await sync(ctx, cursor());
    const meta = metaOf(child(db, "g/p!9#reviewer-1"));
    expect(meta).toEqual({
      repo: "g/p",
      number: 9,
      reviewer_id: 1,
      state: "approved",
      author_name: "alice L",
    });
    expect(meta).not.toHaveProperty("pr_number");
    expect(
      db.query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'reviewed'").get(),
    ).toEqual({
      n: 0,
    });
  });

  test("a reviewer who drops out of the response is removed by reconciliation", async () => {
    const { db, ctx } = setup();
    route([mrHit(9)], {
      reviewers: () => json([reviewer(1, "approved"), reviewer(2, "reviewed", "b")]),
    });
    const r1 = await sync(ctx, cursor());
    expect(child(db, "g/p!9#reviewer-2")).not.toBeNull();
    route([mrHit(9)], { reviewers: () => json([reviewer(1, "approved")]) });
    await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(child(db, "g/p!9#reviewer-2")).toBeNull();
    expect(child(db, "g/p!9#reviewer-1")).not.toBeNull();
    expect(child(db, "g/p!9")).not.toBeNull();
  });
});

describe("the GitLab review pass: discussions", () => {
  test("discussion notes become review_comment rows; system notes are skipped; in_reply_to is the discussion's first note", async () => {
    const { db, ctx } = setup();
    const position = { new_path: "src/a.ts", old_path: "src/a.ts", new_line: 42, old_line: null };
    route([mrHit(9)], {
      discussions: () =>
        json([
          {
            id: "d1",
            individual_note: false,
            notes: [note(11, { position }), note(12, { position })],
          },
          { id: "d2", individual_note: true, notes: [note(21)] },
          { id: "d3", individual_note: true, notes: [note(31, { system: true, body: "merged" })] },
          // A system note first in a discussion does not make the next note a reply to it.
          { id: "d4", individual_note: false, notes: [note(41, { system: true }), note(42)] },
        ]),
    });
    await sync(ctx, cursor());
    const a = child(db, "g/p!9#comment-11");
    expect(a?.type).toBe("review_comment");
    expect(a?.parent_item_id).toBe("gitlab:g/p!9");
    expect(a?.resolve_key).toBeNull();
    expect(a?.body_preview).toContain("note 11");
    expect(a?.modified_at).toBe(Date.parse("2026-11-03T11:00:00Z"));
    expect(metaOf(a)).toEqual({
      repo: "g/p",
      number: 9,
      comment_id: 11,
      kind: "inline",
      path: "src/a.ts",
      line: 42,
      author_name: "Bob B",
    });
    expect(metaOf(child(db, "g/p!9#comment-12"))).toMatchObject({
      kind: "inline",
      in_reply_to: 11,
    });
    expect(metaOf(child(db, "g/p!9#comment-21"))).toEqual({
      repo: "g/p",
      number: 9,
      comment_id: 21,
      kind: "conversation",
      author_name: "Bob B",
    });
    expect(child(db, "g/p!9#comment-31")).toBeNull();
    expect(child(db, "g/p!9#comment-41")).toBeNull();
    expect(metaOf(child(db, "g/p!9#comment-42"))).not.toHaveProperty("in_reply_to");
  });

  test("reviewer_state and review_comment rows carry author_name, omitted when the payload has no name", async () => {
    const { db, ctx } = setup();
    route([mrHit(9)], {
      reviewers: () =>
        json([reviewer(1, "approved", "alice"), { user: { id: 2 }, state: "reviewed" }]),
      discussions: () =>
        json([{ id: "d", notes: [note(11), note(12, { author: { id: 8, username: "carol" } })] }]),
    });
    await sync(ctx, cursor());
    expect(metaOf(child(db, "g/p!9#reviewer-1"))["author_name"]).toBe("alice L");
    expect(metaOf(child(db, "g/p!9#reviewer-2"))).not.toHaveProperty("author_name");
    expect(metaOf(child(db, "g/p!9#comment-11"))["author_name"]).toBe("Bob B");
    // No display name: the username stands in.
    expect(metaOf(child(db, "g/p!9#comment-12"))["author_name"]).toBe("carol");
  });

  test("standup and negotiate lanes see no reviewer_state rows", async () => {
    const { db, ctx } = setup();
    route([mrHit(9)], {
      reviewers: () => json([reviewer(1, "approved")]),
      discussions: () => json([{ id: "d", notes: [note(11)] }]),
    });
    await sync(ctx, cursor());
    db.query(
      "UPDATE item SET author_id = 'person:me' WHERE type IN ('reviewer_state', 'review_comment', 'pr')",
    ).run();
    const now = Date.now();
    expect(laneReviewedPrs(db, "person:me", 365 * 86_400_000).count).toBe(0);
    const w = { fromMs: now - 86_400_000, toMs: now + 86_400_000 };
    expect(selectReviews(db, w, "person:me")).toEqual([]);
    // The merge request itself is a pr row and is not a child.
    expect(selectActivePrs(db, w, "person:me").every((r) => r.id === "gitlab:g/p!9")).toBe(true);
  });
});
