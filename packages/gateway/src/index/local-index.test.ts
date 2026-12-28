/**
 * local-index.test.ts — branch coverage for LocalIndex
 *
 * Uses real in-memory SQLite + LocalIndex.ensureSchema.
 * No mocks, no `any`, no `biome-ignore`.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "./item-store.ts";
import { LocalIndex } from "./local-index.ts";
import { makeIndex, makeItem } from "./testing/local-index.test-helpers.ts";

// ---------------------------------------------------------------------------
// ensureSchema
// ---------------------------------------------------------------------------

describe("LocalIndex.ensureSchema", () => {
  test("runs migrations and sets user_version to SCHEMA_VERSION", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const row = db.query("PRAGMA user_version").get() as { user_version: number };
    expect(row["user_version"]).toBe(LocalIndex.SCHEMA_VERSION);
  });

  test("is idempotent — calling twice does not throw", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    expect(() => LocalIndex.ensureSchema(db)).not.toThrow();
  });

  test("foreign_keys pragma is ON after ensureSchema", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const row = db.query("PRAGMA foreign_keys").get() as { foreign_keys: number };
    expect(row["foreign_keys"]).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// getDatabase / rawDb
// ---------------------------------------------------------------------------

describe("LocalIndex.getDatabase / rawDb", () => {
  test("getDatabase returns the underlying Database", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const idx = new LocalIndex(db);
    expect(idx.getDatabase()).toBe(db);
  });

  test("rawDb returns the same Database instance", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const idx = new LocalIndex(db);
    expect(idx.rawDb).toBe(db);
  });
});

// ---------------------------------------------------------------------------
// upsert / delete branches
// ---------------------------------------------------------------------------

describe("LocalIndex upsert + delete", () => {
  test("upsert inserts a new item retrievable by search", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "u1", name: "unique name alpha" }));
    const hits = idx.search({ name: "unique name alpha" });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.id).toBe("u1");
  });

  test("upsert schedules embedding when scheduleItemEmbedding is provided", () => {
    const scheduled: string[] = [];
    const idx = makeIndex({ scheduleItemEmbedding: (id) => scheduled.push(id) });
    idx.upsert(makeItem({ id: "emb1", name: "embed me" }));
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]).toContain("emb1");
  });

  test("upsert with no scheduleItemEmbedding option does not throw", () => {
    const idx = makeIndex();
    expect(() => idx.upsert(makeItem())).not.toThrow();
  });

  test("upsert can include url field (NimbusItem.url branch)", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "withurl", url: "https://example.com/item" }));
    const hits = idx.search({ name: "Test Item" });
    expect(hits.some((h) => h.url === "https://example.com/item")).toBe(true);
  });

  test("upsert with itemType 'event' round-trips as event", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "ev1", itemType: "event", name: "Team event" }));
    const hits = idx.search({ name: "Team event" });
    expect(hits[0]?.itemType).toBe("event");
  });

  test("upsert round-trips every ops item type instead of coercing to file", () => {
    const idx = makeIndex();
    const opsTypes = ["ci_run", "pr", "issue", "deployment", "incident", "web_clip"];
    for (const t of opsTypes) {
      idx.upsert(makeItem({ id: `ops-${t}`, itemType: t, name: `ops item ${t}` }));
    }
    for (const t of opsTypes) {
      const hits = idx.search({ name: `ops item ${t}` });
      expect(hits.find((h) => h.id === `ops-${t}`)?.itemType).toBe(t);
    }
  });

  test("upsert round-trips an item type this gateway build does not know", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "future-1", itemType: "dora_metric", name: "future typed item" }));
    const hits = idx.search({ name: "future typed item" });
    expect(hits.find((h) => h.id === "future-1")?.itemType).toBe("dora_metric");
  });

  test("upsert preserves 'folder', which the gateway really does emit", () => {
    // google-drive-sync.ts:173 emits `type: isFolder ? "folder" : "file"`.
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "fold-1", itemType: "folder", name: "a real folder" }));
    const hits = idx.search({ name: "a real folder" });
    expect(hits.find((h) => h.id === "fold-1")?.itemType).toBe("folder");
  });

  test("upsert with itemType 'email' round-trips as email", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "em1", itemType: "email", name: "Weekly digest" }));
    const hits = idx.search({ name: "Weekly digest" });
    expect(hits[0]?.itemType).toBe("email");
  });

  test("upsert with itemType 'task' round-trips as task", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "t1", itemType: "task", name: "My task" }));
    const hits = idx.search({ name: "My task" });
    expect(hits[0]?.itemType).toBe("task");
  });

  test("upsert with itemType 'folder' round-trips as folder", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "f1", itemType: "folder", name: "Documents folder" }));
    const hits = idx.search({ name: "Documents folder" });
    expect(hits[0]?.itemType).toBe("folder");
  });

  test("upsert with itemType 'photo' round-trips as photo", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "p1", itemType: "photo", name: "Beach photo" }));
    const hits = idx.search({ name: "Beach photo" });
    expect(hits[0]?.itemType).toBe("photo");
  });

  test("upsert with unknown itemType round-trips as-is, no fallback to 'file'", () => {
    const idx = makeIndex();
    // Use the db directly to insert a row with an unknown type
    const db = idx.getDatabase();
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "test-svc",
      type: "widget", // not a known type
      externalId: "w1",
      title: "Widget item",
      modifiedAt: now,
      syncedAt: now,
    });
    const hits = idx.search({ name: "Widget item" });
    expect(hits[0]?.itemType).toBe("widget");
  });

  test("delete by external_id removes the item", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "del1", name: "Delete me" }));
    idx.delete("del1");
    expect(idx.search({ name: "Delete me" })).toEqual([]);
  });

  test("delete by primary key (id column) removes the item", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "pk1", service: "svc2", name: "PK delete" }));
    // Primary key is "svc2:pk1"
    idx.delete("svc2:pk1");
    expect(idx.search({ name: "PK delete" })).toEqual([]);
  });

  test("delete of non-existent id is a no-op", () => {
    const idx = makeIndex();
    expect(() => idx.delete("does-not-exist")).not.toThrow();
  });

  test("delete throws when external_id is ambiguous across services", () => {
    // Insert the same external_id for two different services directly
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "svc-a",
      type: "file",
      externalId: "shared-id",
      title: "A file",
      modifiedAt: now,
      syncedAt: now,
    });
    upsertIndexedItem(db, {
      service: "svc-b",
      type: "file",
      externalId: "shared-id",
      title: "B file",
      modifiedAt: now,
      syncedAt: now,
    });
    // Both rows have the same external_id but different primary keys
    expect(() => idx.delete("shared-id")).toThrow(/ambiguous/);
  });
});

// ---------------------------------------------------------------------------
// dedupeRankedByCanonicalUrl edge cases
// ---------------------------------------------------------------------------

describe("dedupeRankedByCanonicalUrl edge cases", () => {
  test("item with no canonical_url is not deduped", () => {
    const idx = makeIndex();
    idx.upsert(makeItem({ id: "nocanon1", name: "No canon alpha" }));
    idx.upsert(makeItem({ id: "nocanon2", name: "No canon beta" }));
    // Search without name to avoid FTS
    const results = idx.searchRanked({}, {});
    expect(results).toHaveLength(2);
  });

  test("items with different canonical URLs are not merged", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "svc1",
      type: "file",
      externalId: "d1",
      title: "Dedupe test doc",
      modifiedAt: now,
      syncedAt: now,
      canonicalUrl: "https://a.example.com/1",
    });
    upsertIndexedItem(db, {
      service: "svc2",
      type: "file",
      externalId: "d2",
      title: "Dedupe test doc",
      modifiedAt: now - 1,
      syncedAt: now,
      canonicalUrl: "https://b.example.com/2",
    });
    const results = idx.searchRanked({ name: "Dedupe test doc" }, {});
    expect(results).toHaveLength(2);
  });

  test("empty-string canonical_url is treated as no canonical", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "test:empty-canon",
        "test",
        "file",
        "empty-canon",
        "Empty canon item",
        null,
        null,
        "",
        now,
        null,
        null,
        now,
        0,
      ],
    );
    const results = idx.searchRanked({}, {});
    expect(results).toHaveLength(1);
    expect(results[0]?.canonicalUrl).toBeUndefined();
  });

  test("canonical_url is trimmed before dedup comparison", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "svc1",
      type: "file",
      externalId: "trim1",
      title: "Trim canon doc",
      modifiedAt: now,
      syncedAt: now,
      // Already trimmed — dedupe must normalize the OTHER (padded) value to match this.
      canonicalUrl: "https://canon.example.com/trimmed",
    });
    upsertIndexedItem(db, {
      service: "svc2",
      type: "file",
      externalId: "trim2",
      title: "Trim canon doc",
      modifiedAt: now - 1,
      syncedAt: now,
      canonicalUrl: "  https://canon.example.com/trimmed  ",
    });
    const results = idx.searchRanked({ name: "Trim canon doc" }, {});
    expect(results).toHaveLength(1);
    expect(results[0]?.duplicates).toContain("svc2");
  });
});
