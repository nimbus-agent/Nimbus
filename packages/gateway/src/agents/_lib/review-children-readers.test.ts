import { describe, expect, test } from "bun:test";
import { upsertReview, upsertReviewComment } from "../../connectors/_lib/github/reviews.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../../connectors/connector-sync-test-helpers.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { selectActivePrs, selectReviews } from "../standup-queries.ts";
import { laneReviewedPrs } from "./negotiate/lanes-prs.ts";

/**
 * Slice 3 adds `review_comment` and `reviewer_state` rows beside `review`. The existing readers of `review`
 * rows (the negotiate lanes and standup) select on `type = 'review'`, so they must see neither new type, and a
 * review the pass writes keeps GitHub's raw `state` casing exactly as the events feed always stored it.
 */

const ME = "person:me";
const NOW = Date.UTC(2026, 10, 20, 12);

function seeded() {
  const db = createMemoryIndexDb();
  const ctx = { ...syncTestContext(db, createStubVault({}), "github"), resolvePerson: () => ME };
  upsertReview(
    ctx,
    "acme/app",
    {
      id: 1,
      state: "APPROVED",
      body: "ship it",
      submitted_at: new Date(NOW - 60_000).toISOString(),
      user: { login: "me" },
    },
    7,
    NOW,
  );
  upsertReviewComment(
    ctx,
    "acme/app",
    7,
    {
      id: 2,
      body: "a line note",
      path: "a.ts",
      line: 3,
      updated_at: new Date(NOW - 30_000).toISOString(),
      user: { login: "me" },
    },
    "inline",
    NOW,
  );
  upsertReviewComment(
    ctx,
    "acme/app",
    7,
    {
      id: 3,
      body: "a thread note",
      created_at: new Date(NOW - 20_000).toISOString(),
      user: { login: "me" },
    },
    "conversation",
    NOW,
  );
  // A forge-side reviewer verdict (GitLab and Bitbucket write these from Task 4 on).
  upsertIndexedItem(db, {
    service: "github",
    type: "reviewer_state",
    externalId: "acme/app#7#reviewer-me",
    title: "Reviewer on acme/app#7",
    body: "",
    modifiedAt: NOW - 10_000,
    syncedAt: NOW,
    authorId: ME,
    metadata: {
      repo: "acme/app",
      number: 7,
      reviewer_id: "me",
      state: "approved",
      author_name: "me",
    },
    parentItemId: "github:acme/app#7",
  });
  return db;
}

describe("existing review readers", () => {
  test("negotiate lanes and standup see no review_comment or reviewer_state rows, and a review row's state keeps its raw casing", () => {
    const db = seeded();
    const types = db.query("SELECT type FROM item WHERE author_id = ? ORDER BY type").all(ME);
    expect(types).toEqual([
      { type: "review" },
      { type: "review_comment" },
      { type: "review_comment" },
      { type: "reviewer_state" },
    ]);

    const lane = laneReviewedPrs(db, ME, 10 * 365 * 86_400_000);
    expect(lane.count).toBe(1);
    expect(lane.evidence.refs.map((r) => r.title)).toEqual(["Review on acme/app#7"]);

    const w = { fromMs: NOW - 86_400_000, toMs: NOW + 1 };
    expect(selectReviews(db, w, ME).map((r) => r.id)).toEqual(["github:acme/app#7#review-1"]);
    expect(selectActivePrs(db, w, ME)).toEqual([]);

    const meta = db
      .query("SELECT metadata FROM item WHERE id = 'github:acme/app#7#review-1'")
      .get() as { metadata: string };
    expect((JSON.parse(meta.metadata) as { state: string }).state).toBe("APPROVED");
    db.close();
  });
});
