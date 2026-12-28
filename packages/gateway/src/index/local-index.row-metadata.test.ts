import { describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "./item-store.ts";
import { makeIndex } from "./testing/local-index.test-helpers.ts";

// ---------------------------------------------------------------------------
// rowToItem — metadata column branches (applyItemMetadataColumn)
// ---------------------------------------------------------------------------

describe("rowToItem metadata column branches", () => {
  test("url is set when url column is non-empty", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "test",
      type: "file",
      externalId: "url1",
      title: "Has URL",
      url: "https://nimbus.test/item",
      modifiedAt: now,
      syncedAt: now,
    });
    const results = idx.search({ name: "Has URL" });
    expect(results[0]?.url).toBe("https://nimbus.test/item");
  });

  test("url is omitted when url column is empty string", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    // url stored as "" is treated as null/undefined
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "test:url-empty",
        "test",
        "file",
        "url-empty",
        "Empty URL item",
        null,
        "",
        null,
        now,
        null,
        null,
        now,
        0,
      ],
    );
    const results = idx.search({ name: "Empty URL item" });
    expect(results[0]?.url).toBeUndefined();
  });

  test("metadata mime_type is extracted into mimeType field", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "test",
      type: "file",
      externalId: "meta1",
      title: "MIME item",
      modifiedAt: now,
      syncedAt: now,
      metadata: { mime_type: "application/pdf" },
    });
    const results = idx.search({ name: "MIME item" });
    expect(results[0]?.mimeType).toBe("application/pdf");
  });

  test("metadata size_bytes is extracted into sizeBytes field", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "test",
      type: "file",
      externalId: "meta2",
      title: "Size item",
      modifiedAt: now,
      syncedAt: now,
      metadata: { size_bytes: 12345 },
    });
    const results = idx.search({ name: "Size item" });
    expect(results[0]?.sizeBytes).toBe(12345);
  });

  test("metadata parent_id is extracted into parentId field", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "test",
      type: "file",
      externalId: "meta3",
      title: "Parent item",
      modifiedAt: now,
      syncedAt: now,
      metadata: { parent_id: "folder-abc" },
    });
    const results = idx.search({ name: "Parent item" });
    expect(results[0]?.parentId).toBe("folder-abc");
  });

  test("metadata created_at is extracted into createdAt field", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    const created = now - 100_000;
    upsertIndexedItem(db, {
      service: "test",
      type: "file",
      externalId: "meta4",
      title: "Created at item",
      modifiedAt: now,
      syncedAt: now,
      metadata: { created_at: created },
    });
    const results = idx.search({ name: "Created at item" });
    expect(results[0]?.createdAt).toBe(created);
  });

  test("metadata with extra keys preserved in rawMeta", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "test",
      type: "file",
      externalId: "meta5",
      title: "Extra meta item",
      modifiedAt: now,
      syncedAt: now,
      metadata: { custom_field: "hello" },
    });
    const results = idx.search({ name: "Extra meta item" });
    expect(results[0]?.rawMeta?.["custom_field"]).toBe("hello");
  });

  test("metadata empty object leaves rawMeta unset", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "test",
      type: "file",
      externalId: "meta6",
      title: "No meta item",
      modifiedAt: now,
      syncedAt: now,
      metadata: {},
    });
    const results = idx.search({ name: "No meta item" });
    expect(results[0]?.rawMeta).toBeUndefined();
  });

  test("metadata null/undefined leaves rawMeta unset", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    // Insert with null metadata
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "test:meta-null",
        "test",
        "file",
        "meta-null",
        "Null meta item",
        null,
        null,
        null,
        now,
        null,
        null,
        now,
        0,
      ],
    );
    const results = idx.search({ name: "Null meta item" });
    expect(results[0]?.rawMeta).toBeUndefined();
  });
});
