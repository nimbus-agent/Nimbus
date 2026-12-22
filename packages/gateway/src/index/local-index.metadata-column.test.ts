import { describe, expect, test } from "bun:test";
import { makeIndex } from "./testing/local-index.test-helpers.ts";

// ---------------------------------------------------------------------------
// rowToItem — metadata column branches (applyItemMetadataColumn)
// ---------------------------------------------------------------------------

describe("rowToItem metadata column branches", () => {
  test("applyItemMetadataColumn: invalid JSON leaves rawMeta unset (catch branch)", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    // Insert corrupted JSON directly
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "test:bad-json",
        "test",
        "file",
        "bad-json",
        "Bad JSON meta",
        null,
        null,
        null,
        now,
        null,
        "{invalid",
        now,
        0,
      ],
    );
    // Should not throw — JSON.parse error is swallowed
    expect(() => idx.search({ name: "Bad JSON meta" })).not.toThrow();
    const results = idx.search({ name: "Bad JSON meta" });
    expect(results[0]?.rawMeta).toBeUndefined();
  });

  test("applyItemMetadataColumn: JSON array is ignored (not an object)", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "test:json-array",
        "test",
        "file",
        "json-array",
        "JSON Array meta",
        null,
        null,
        null,
        now,
        null,
        "[1,2,3]",
        now,
        0,
      ],
    );
    const results = idx.search({ name: "JSON Array meta" });
    expect(results[0]?.rawMeta).toBeUndefined();
  });

  test("applyItemMetadataColumn: JSON null is ignored", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "test:json-null",
        "test",
        "file",
        "json-null",
        "JSON Null meta",
        null,
        null,
        null,
        now,
        null,
        "null",
        now,
        0,
      ],
    );
    const results = idx.search({ name: "JSON Null meta" });
    expect(results[0]?.rawMeta).toBeUndefined();
  });

  test("applyItemMetadataColumn: mime_type non-string is not set", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "test:mime-nonstr",
        "test",
        "file",
        "mime-nonstr",
        "Mime nonstring",
        null,
        null,
        null,
        now,
        null,
        '{"mime_type":42}',
        now,
        0,
      ],
    );
    const results = idx.search({ name: "Mime nonstring" });
    expect(results[0]?.mimeType).toBeUndefined();
  });

  test("applyItemMetadataColumn: size_bytes non-number is not set", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "test:size-str",
        "test",
        "file",
        "size-str",
        "Size NonNumber",
        null,
        null,
        null,
        now,
        null,
        // typeof !== "number" arm
        '{"size_bytes":"not-a-number"}',
        now,
        0,
      ],
    );
    const results = idx.search({ name: "Size NonNumber" });
    expect(results[0]?.sizeBytes).toBeUndefined();
  });

  test("applyItemMetadataColumn: size_bytes non-finite is not set", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "test:size-inf",
        "test",
        "file",
        "size-inf",
        "Size Infinity",
        null,
        null,
        null,
        now,
        null,
        // 1e309 parses to a numeric Infinity → typeof === "number" but !isFinite arm
        '{"size_bytes":1e309}',
        now,
        0,
      ],
    );
    const results = idx.search({ name: "Size Infinity" });
    expect(results[0]?.sizeBytes).toBeUndefined();
  });

  test("applyItemMetadataColumn: parent_id non-string is not set", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "test:pid-nonstr",
        "test",
        "file",
        "pid-nonstr",
        "ParentId nonstring",
        null,
        null,
        null,
        now,
        null,
        '{"parent_id":99}',
        now,
        0,
      ],
    );
    const results = idx.search({ name: "ParentId nonstring" });
    expect(results[0]?.parentId).toBeUndefined();
  });

  test("applyItemMetadataColumn: created_at non-number is not set", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "test:cat-str",
        "test",
        "file",
        "cat-str",
        "CreatedAt nonnumber",
        null,
        null,
        null,
        now,
        null,
        // typeof !== "number" arm
        '{"created_at":"nan"}',
        now,
        0,
      ],
    );
    const results = idx.search({ name: "CreatedAt nonnumber" });
    expect(results[0]?.createdAt).toBeUndefined();
  });

  test("applyItemMetadataColumn: created_at non-finite is not set", () => {
    const idx = makeIndex();
    const db = idx.getDatabase();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "test:cat-inf",
        "test",
        "file",
        "cat-inf",
        "CreatedAt infinity",
        null,
        null,
        null,
        now,
        null,
        // 1e309 parses to a numeric Infinity → typeof === "number" but !isFinite arm
        '{"created_at":1e309}',
        now,
        0,
      ],
    );
    const results = idx.search({ name: "CreatedAt infinity" });
    expect(results[0]?.createdAt).toBeUndefined();
  });
});
