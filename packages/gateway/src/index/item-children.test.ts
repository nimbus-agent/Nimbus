import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { listChildItems, listDirectChildIds } from "./item-children.ts";
import { itemPrimaryKey } from "./item-key.ts";
import { deleteItemByPrimaryKey, upsertIndexedItem } from "./item-store.ts";
import { LocalIndex } from "./local-index.ts";

const PR_URL = "https://github.com/acme/app/pull/7";
const PR_ID = itemPrimaryKey("github", "acme/app#7");
const CHILD_TYPES = ["review", "reviewer_state", "review_comment"] as const;

function db(): Database {
  const d = new Database(":memory:");
  LocalIndex.ensureSchema(d);
  return d;
}

function seedPr(d: Database): void {
  upsertIndexedItem(d, {
    service: "github",
    type: "pr",
    externalId: "acme/app#7",
    title: "The pull request",
    body: "parentword",
    url: PR_URL,
    canonicalUrl: PR_URL,
    modifiedAt: 1,
    metadata: { repo: "acme/app", number: 7, state: "open" },
    syncedAt: 1,
  });
}

function seedChild(
  d: Database,
  c: {
    service?: string;
    type?: string;
    externalId: string;
    parentItemId?: string;
    modifiedAt?: number;
    body?: string;
  },
): string {
  const service = c.service ?? "github";
  upsertIndexedItem(d, {
    service,
    type: c.type ?? "review_comment",
    externalId: c.externalId,
    title: `child ${c.externalId}`,
    body: c.body ?? "childword",
    url: `${PR_URL}#issuecomment-${c.externalId}`,
    canonicalUrl: `${PR_URL}#issuecomment-${c.externalId}`,
    modifiedAt: c.modifiedAt ?? 2,
    metadata: { repo: "acme/app", number: 7 },
    syncedAt: 2,
    ...(c.parentItemId === undefined ? {} : { parentItemId: c.parentItemId }),
  });
  return itemPrimaryKey(service, c.externalId);
}

function exists(d: Database, id: string): boolean {
  return d.query("SELECT 1 FROM item WHERE id = ?").get(id) !== null;
}

function ftsHits(d: Database, word: string): number {
  return (
    d.query("SELECT count(*) AS n FROM item_fts WHERE item_fts MATCH ?").get(word) as { n: number }
  ).n;
}

function graphEntity(d: Database, externalId: string): void {
  d.run(
    "INSERT OR IGNORE INTO graph_entity (id, type, external_id, label, service) VALUES (?, 'review', ?, 'l', 'github')",
    [`g-${externalId}`, externalId],
  );
}

function graphCount(d: Database, externalId: string): number {
  return (
    d.query("SELECT count(*) AS n FROM graph_entity WHERE external_id = ?").get(externalId) as {
      n: number;
    }
  ).n;
}

describe("listChildItems", () => {
  test("returns the parent's children of the asked types, ordered by modified_at", () => {
    const d = db();
    seedPr(d);
    seedChild(d, { externalId: "c3", parentItemId: PR_ID, modifiedAt: 30 });
    seedChild(d, { externalId: "c1", type: "review", parentItemId: PR_ID, modifiedAt: 10 });
    seedChild(d, { externalId: "c2", type: "reviewer_state", parentItemId: PR_ID, modifiedAt: 20 });
    seedChild(d, { externalId: "other", type: "issue", parentItemId: PR_ID, modifiedAt: 5 });
    seedChild(d, { externalId: "orphan", modifiedAt: 1 });
    expect(listChildItems(d, "github", PR_ID, CHILD_TYPES)).toEqual([
      { id: itemPrimaryKey("github", "c1"), externalId: "c1", type: "review" },
      { id: itemPrimaryKey("github", "c2"), externalId: "c2", type: "reviewer_state" },
      { id: itemPrimaryKey("github", "c3"), externalId: "c3", type: "review_comment" },
    ]);
    expect(listChildItems(d, "github", PR_ID, [])).toEqual([]);
    d.close();
  });

  test("never returns another service's row for the same parent id", () => {
    const d = db();
    seedPr(d);
    seedChild(d, { externalId: "mine", parentItemId: PR_ID });
    seedChild(d, { service: "gitlab", externalId: "theirs", parentItemId: PR_ID });
    expect(listChildItems(d, "github", PR_ID, CHILD_TYPES).map((r) => r.externalId)).toEqual([
      "mine",
    ]);
    expect(listChildItems(d, "gitlab", PR_ID, CHILD_TYPES).map((r) => r.externalId)).toEqual([
      "theirs",
    ]);
    d.close();
  });
});

describe("the parent link on upsert", () => {
  test("a child keeps its parent when re-upserted without one", () => {
    const d = db();
    seedPr(d);
    const id = seedChild(d, { externalId: "c1", type: "review", parentItemId: PR_ID });
    seedChild(d, { externalId: "c1", type: "review", body: "edited" });
    expect(d.query("SELECT parent_item_id, body FROM item WHERE id = ?").get(id)).toEqual({
      parent_item_id: PR_ID,
      body: "edited",
    });
    d.close();
  });

  test("a row with a parent has no resolve_key", () => {
    const d = db();
    seedPr(d);
    const child = seedChild(d, { externalId: "c1", parentItemId: PR_ID });
    const lone = seedChild(d, { externalId: "c2" });
    const key = (id: string) =>
      (d.query("SELECT resolve_key FROM item WHERE id = ?").get(id) as { resolve_key: unknown })
        .resolve_key;
    expect(key(child)).toBeNull();
    expect(key(PR_ID)).toBe(PR_URL);
    expect(key(lone)).not.toBeNull();
    // Re-upserting the child without its parent keeps the parent, so it stays keyless.
    seedChild(d, { externalId: "c1" });
    expect(key(child)).toBeNull();
    d.close();
  });
});

describe("deleting a parent", () => {
  test("deleting a pr deletes its children with their FTS and graph rows", () => {
    const d = db();
    seedPr(d);
    const a = seedChild(d, { externalId: "c1", type: "review", parentItemId: PR_ID });
    const b = seedChild(d, { externalId: "c2", parentItemId: PR_ID });
    const unrelated = seedChild(d, { externalId: "c3", body: "keepword" });
    graphEntity(d, a);
    graphEntity(d, b);
    expect(ftsHits(d, "childword")).toBe(2);
    deleteItemByPrimaryKey(d, PR_ID, 77);
    expect([PR_ID, a, b].map((id) => exists(d, id))).toEqual([false, false, false]);
    expect(exists(d, unrelated)).toBe(true);
    expect(ftsHits(d, "childword")).toBe(0);
    expect(ftsHits(d, "parentword")).toBe(0);
    expect(ftsHits(d, "keepword")).toBe(1);
    expect(graphCount(d, a) + graphCount(d, b)).toBe(0);
    d.close();
  });

  test("another service's row naming the same parent id is not deleted", () => {
    const d = db();
    seedPr(d);
    const foreign = seedChild(d, { service: "gitlab", externalId: "x", parentItemId: PR_ID });
    deleteItemByPrimaryKey(d, PR_ID);
    expect(exists(d, PR_ID)).toBe(false);
    expect(exists(d, foreign)).toBe(true);
    d.close();
  });

  test("a self-parented row is not followed", () => {
    const d = db();
    const self = itemPrimaryKey("github", "acme/app#9");
    upsertIndexedItem(d, {
      service: "github",
      type: "pr",
      externalId: "acme/app#9",
      title: "self",
      modifiedAt: 1,
      metadata: { state: "open" },
      syncedAt: 1,
      parentItemId: self,
    });
    // A row whose parent is itself is not its own child.
    expect(listDirectChildIds(d, "github", self)).toEqual([]);
    expect(() => deleteItemByPrimaryKey(d, self, 5)).not.toThrow();
    expect(exists(d, self)).toBe(false);
    // One delete, so one existence marker: the row was not visited twice.
    expect(d.query("SELECT count(*) AS n FROM item_history WHERE key = '__deleted'").get()).toEqual(
      { n: 1 },
    );
    d.close();
  });

  test("grandchildren are not deleted", () => {
    const d = db();
    seedPr(d);
    const review = seedChild(d, { externalId: "r1", type: "review", parentItemId: PR_ID });
    const reply = seedChild(d, { externalId: "c1", parentItemId: review });
    deleteItemByPrimaryKey(d, PR_ID);
    expect(exists(d, review)).toBe(false);
    expect(exists(d, reply)).toBe(true);
    d.close();
  });
});
