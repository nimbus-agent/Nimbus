import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  COMMENTS_READ_LIMIT,
  listChildItems,
  listCommentRows,
  listDirectChildIds,
  listReviewRows,
  REVIEWS_READ_LIMIT,
} from "./item-children.ts";
import { upsertIndexedItem } from "./item-store.ts";
import { openMigratedMemoryDb } from "./migrated-db-template.ts";

let db: Database;
beforeEach(() => {
  db = openMigratedMemoryDb();
});
afterEach(() => db.close());

const PARENT = "github:o/r#1";

function child(externalId: string, type: string, modifiedAt: number, service = "github"): void {
  upsertIndexedItem(db, {
    service,
    type,
    externalId,
    title: externalId,
    modifiedAt,
    syncedAt: 1,
    parentItemId: PARENT,
  });
}

describe("item children", () => {
  test("lists a parent's own service's children of the asked types, oldest first", () => {
    child("b", "review", 2);
    child("a", "review_comment", 1);
    child("c", "review", 3, "gitlab");
    expect(listChildItems(db, "github", PARENT, ["review", "review_comment"])).toEqual([
      { id: "github:a", externalId: "a", type: "review_comment" },
      { id: "github:b", externalId: "b", type: "review" },
    ]);
    expect(listChildItems(db, "github", PARENT, [])).toEqual([]);
    expect(listDirectChildIds(db, "github", PARENT)).toEqual(["github:a", "github:b"]);
  });

  test("a row that names itself as parent is not its own child", () => {
    child("o/r#1", "pr", 1);
    expect(listDirectChildIds(db, "github", PARENT)).toEqual([]);
  });

  test("reviews and comments keep the newest up to the limit and say when there are more", () => {
    for (let i = 0; i <= REVIEWS_READ_LIMIT; i += 1) child(`r${String(i)}`, "review", i);
    child("comment", "review_comment", 1);
    const reviews = listReviewRows(db, "github", PARENT);
    expect(reviews.truncated).toBe(true);
    expect(reviews.rows).toHaveLength(REVIEWS_READ_LIMIT);
    expect([reviews.rows[0]?.id, reviews.rows.at(-1)?.id]).toEqual([
      "github:r1",
      `github:r${String(REVIEWS_READ_LIMIT)}`,
    ]);
    const comments = listCommentRows(db, "github", PARENT);
    expect(comments).toMatchObject({ truncated: false, rows: [{ id: "github:comment" }] });
    expect(comments.rows.length).toBeLessThan(COMMENTS_READ_LIMIT);
  });
});
