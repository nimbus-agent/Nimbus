import { describe, expect, test } from "bun:test";

import { createBitbucketSyncable } from "../../bitbucket-sync.ts";
import { decodeNimbusJsonCursorObject } from "../../nimbus-json-cursor.ts";
import {
  API,
  child,
  comment,
  cursor,
  ENSURE_MCP,
  h,
  installStubbedFetch,
  json,
  listCalls,
  listedPr,
  metaOf,
  OWNER,
  PREFIX,
  participant,
  reviewCalls,
  route,
  setup,
  withCursor,
} from "./__fixtures__/review-pass-harness.ts";
import { decodeBitbucketReviewCursor } from "./cursor.ts";
import { upsertFromPullRequest } from "./pr-upsert.ts";

/**
 * The Bitbucket review pass (Phase 8.5 slice 3, "Reviews you receive"), driven through the real syncable
 * with a stubbed `fetch` (`__fixtures__/review-pass-harness.ts`).
 */

installStubbedFetch();

const sync = (ctx: ReturnType<typeof setup>["ctx"], cur: string | null) =>
  createBitbucketSyncable(ENSURE_MCP).sync(ctx, cur);

describe("the Bitbucket review pass: pull requests", () => {
  test("open authored PRs are listed per workspace by updated_on and upserted keeping the stored branch", async () => {
    const { db, ctx } = setup();
    // The periodic sync knew ws/app#9 and its branch; the workspace list payload carries no source branch.
    upsertFromPullRequest(
      ctx,
      "ws/app",
      {
        id: 9,
        title: "old title",
        state: "OPEN",
        created_on: "2026-10-01T00:00:00Z",
        source: { branch: { name: "feat/stored" } },
      },
      Date.now(),
    );
    route([
      listedPr(7, "2026-11-01T00:00:00Z"),
      listedPr(9, "2026-11-03T00:00:00Z"),
      listedPr(8, "2026-11-02T00:00:00Z", "ws/other"),
    ]);
    await sync(ctx, cursor());

    const user = h.calls.find((c) => new URL(c.url).pathname === "/2.0/user");
    expect(user?.method).toBe("GET");
    expect(user?.redirect).toBe("manual");
    const list = listCalls()[0];
    const u = new URL(list?.url ?? "");
    expect(u.pathname).toBe(`/2.0/workspaces/ws/pullrequests/${encodeURIComponent(OWNER)}`);
    expect(u.searchParams.get("state")).toBe("OPEN");
    expect(u.searchParams.get("sort")).toBe("-updated_on");
    expect(list?.method).toBe("GET");
    expect(list?.redirect).toBe("manual");

    const nine = child(db, "ws/app#9");
    expect(nine?.type).toBe("pr");
    expect(nine?.parent_item_id).toBeNull();
    expect(metaOf(nine)).toMatchObject({ branch: "feat/stored", repo: "ws/app", number: 9 });
    expect(child(db, "ws/app#7")?.type).toBe("pr");
    expect(child(db, "ws/other#8")?.type).toBe("pr");

    // Newest first: the pass visits 9, then 8, then 7.
    const visited = [
      ...new Set(
        reviewCalls().map((c) => {
          const parts = new URL(c.url).pathname.split("/");
          return `${parts[3] ?? ""}/${parts[4] ?? ""}#${parts[6] ?? ""}`;
        }),
      ),
    ];
    expect(visited).toEqual(["ws/app#9", "ws/other#8", "ws/app#7"]);
  });

  test("workspaces are derived from the synced repos, each listed once", async () => {
    const { ctx } = setup();
    route([]);
    await sync(
      ctx,
      cursor({ workspaces: undefined, pendingRepos: ["ws1/a", "ws2/b", "ws1/c", "ws/", "/slug"] }),
    );
    const spaces = listCalls().map((c) => new URL(c.url).pathname.split("/")[3]);
    expect(spaces.sort()).toEqual(["ws1", "ws2"]);
  });

  test("a pass with no known workspace asks for nothing", async () => {
    const { ctx } = setup();
    route([]);
    const r = await sync(ctx, cursor({ workspaces: undefined }));
    expect(h.calls.some((c) => c.url.includes("/user"))).toBe(false);
    const rec = decodeNimbusJsonCursorObject(r.cursor, PREFIX);
    expect(rec).not.toBeNull();
    expect(decodeBitbucketReviewCursor(rec ?? {}).reviewsAt).toBeUndefined();
  });

  test("the owner uuid is cached in the cursor", async () => {
    const { ctx } = setup();
    route([listedPr(9)]);
    const r1 = await sync(ctx, cursor());
    expect(h.calls.filter((c) => new URL(c.url).pathname === "/2.0/user")).toHaveLength(1);
    expect(
      decodeBitbucketReviewCursor(decodeNimbusJsonCursorObject(r1.cursor, PREFIX) ?? {}),
    ).toMatchObject({
      ownerUuid: OWNER,
    });

    h.calls = [];
    await sync(ctx, withCursor(r1.cursor, { reviewsAt: null }));
    expect(h.calls.some((c) => new URL(c.url).pathname === "/2.0/user")).toBe(false);
    expect(listCalls()).toHaveLength(1);
  });

  test("an old cursor without the pass's fields still decodes, and a new one round-trips", async () => {
    expect(
      decodeBitbucketReviewCursor({ since: "2026-11-01T00:00:00.000Z", pendingRepos: [] }),
    ).toEqual({});

    const { ctx } = setup();
    route([listedPr(9)]);
    const r = await sync(ctx, cursor());
    const rec = decodeNimbusJsonCursorObject(r.cursor, PREFIX) ?? {};
    expect(typeof rec["reviewsAt"]).toBe("number");
    expect(decodeBitbucketReviewCursor(rec)).toMatchObject({
      workspaces: ["ws"],
      openPrs: [
        {
          repo: "ws/app",
          id: 9,
          updatedAtMs: Date.parse("2026-11-02T00:00:00Z"),
          fetchedAtMs: expect.any(Number),
        },
      ],
    });
  });
});

describe("the Bitbucket review pass: verdicts", () => {
  test("participants from the PR detail become reviewer_state rows with participated_on; a participant with no verdict is skipped", async () => {
    const { db, ctx } = setup();
    route([listedPr(9)], {}, [
      participant("aaa", { approved: true, participated_on: "2026-11-03T10:00:00Z" }),
      participant("bbb", { state: "changes_requested", participated_on: "2026-11-04T10:00:00Z" }),
      participant("ccc", { state: "approved" }),
      participant("ddd"),
      participant("eee", { state: "needs_work_unknown" }),
      { role: "REVIEWER", approved: true },
    ]);
    await sync(ctx, cursor());
    const state = (u: string) => metaOf(child(db, `ws/app#9#reviewer-${u}`))["state"];
    expect(state("aaa")).toBe("approved");
    expect(state("bbb")).toBe("changes_requested");
    expect(state("ccc")).toBe("approved");
    expect(child(db, "ws/app#9#reviewer-ddd")).toBeNull();
    expect(child(db, "ws/app#9#reviewer-eee")).toBeNull();

    const row = child(db, "ws/app#9#reviewer-bbb");
    expect(row?.type).toBe("reviewer_state");
    expect(row?.parent_item_id).toBe("bitbucket:ws/app#9");
    expect(row?.resolve_key).toBeNull();
    expect(row?.modified_at).toBe(Date.parse("2026-11-04T10:00:00Z"));
    expect(metaOf(row)).toEqual({
      repo: "ws/app",
      number: 9,
      reviewer_id: "bbb",
      state: "changes_requested",
      author_name: "bbb L",
    });
  });

  test("reviewer_state and review_comment rows carry author_name: display name, else nickname, else absent", async () => {
    const { db, ctx } = setup();
    route(
      [listedPr(9)],
      {
        comments: () =>
          json({
            values: [
              comment(1),
              comment(2, { user: { uuid: "{nick}", nickname: "nicky" } }),
              comment(3, { user: { uuid: "{anon}" } }),
            ],
            next: null,
          }),
      },
      [
        participant("aaa", { approved: true }),
        { user: { uuid: "{nick2}", nickname: "nick2" }, approved: true },
        { user: { uuid: "{anon2}" }, approved: true },
      ],
    );
    await sync(ctx, cursor());
    expect(metaOf(child(db, "ws/app#9#reviewer-aaa"))["author_name"]).toBe("aaa L");
    expect(metaOf(child(db, "ws/app#9#reviewer-nick2"))["author_name"]).toBe("nick2");
    expect("author_name" in metaOf(child(db, "ws/app#9#reviewer-anon2"))).toBe(false);
    expect(metaOf(child(db, "ws/app#9#comment-1"))["author_name"]).toBe("Bob B");
    expect(metaOf(child(db, "ws/app#9#comment-2"))["author_name"]).toBe("nicky");
    expect("author_name" in metaOf(child(db, "ws/app#9#comment-3"))).toBe(false);
  });
});

describe("the Bitbucket review pass: comments", () => {
  test("inline and conversation comments become review_comment rows; deleted comments are skipped", async () => {
    const { db, ctx } = setup();
    route([listedPr(9)], {
      comments: () =>
        json({
          values: [
            comment(11, { inline: { path: "src/a.ts", from: null, to: 42 } }),
            comment(12, { parent: { id: 11 } }),
            comment(13, { deleted: true }),
            comment(14, { inline: { path: "src/b.ts", from: 7, to: null } }),
          ],
          next: null,
        }),
    });
    await sync(ctx, cursor());
    const inline = child(db, "ws/app#9#comment-11");
    expect(inline?.type).toBe("review_comment");
    expect(inline?.parent_item_id).toBe("bitbucket:ws/app#9");
    expect(inline?.resolve_key).toBeNull();
    expect(inline?.body_preview).toBe("comment 11");
    expect(metaOf(inline)).toMatchObject({
      repo: "ws/app",
      number: 9,
      comment_id: 11,
      kind: "inline",
      path: "src/a.ts",
      line: 42,
    });
    expect(metaOf(child(db, "ws/app#9#comment-12"))).toMatchObject({
      kind: "conversation",
      in_reply_to: 11,
    });
    expect("path" in metaOf(child(db, "ws/app#9#comment-12"))).toBe(false);
    expect(child(db, "ws/app#9#comment-13")).toBeNull();
    expect(metaOf(child(db, "ws/app#9#comment-14"))["line"]).toBe(7);
    expect(inline?.modified_at).toBe(Date.parse("2026-11-03T11:00:00Z"));
  });

  test("the pull request's comments endpoint is a manual-redirect GET on the API's origin", async () => {
    const { ctx } = setup();
    route([listedPr(9)]);
    await sync(ctx, cursor());
    const calls = reviewCalls();
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.method).toBe("GET");
      expect(c.redirect).toBe("manual");
      expect(c.url.startsWith(API)).toBe(true);
    }
  });
});
