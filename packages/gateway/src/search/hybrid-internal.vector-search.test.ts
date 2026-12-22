import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { isVecLoaded, tryLoadSqliteVec } from "../index/sqlite-vec-load.ts";
import { runVectorSearch } from "./hybrid-internal.ts";
import type { HybridSearchOptions } from "./hybrid-types.ts";
import { freshDb, insertItem } from "./testing/hybrid-internal.test-helpers.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function vecAvailable(): boolean {
  const db = new Database(":memory:");
  tryLoadSqliteVec(db);
  const ok = isVecLoaded(db);
  db.close();
  return ok;
}
const VEC_AVAILABLE = vecAvailable();

// ---------------------------------------------------------------------------
// runVectorSearch
// ---------------------------------------------------------------------------

describe("runVectorSearch", () => {
  // No opts here ever carry a queryEmbedding / queryEmbedding1536, so the third row is the
  // "semantic on, non-empty query, but nothing to search with" case.
  test.each([
    ["semantic=false", "test", false],
    ["nameQ is empty string", "", true],
    ["no embedding vectors provided", "hello", true],
  ])("returns [] when %s", (_label, query, semantic) => {
    const db = freshDb();
    const opts: HybridSearchOptions = { query, limit: 10, embeddingModel: "m1", semantic };
    const result = runVectorSearch(db, opts, 10, undefined, query);
    expect(result).toEqual([]);
    db.close();
  });

  test("semantic defaults to true when undefined", () => {
    // When semantic=undefined, opts.semantic ?? true => true; but no embedding = []
    const db = freshDb();
    const opts: HybridSearchOptions = {
      query: "hello",
      limit: 10,
      embeddingModel: "m1",
      // semantic not set
    };
    const result = runVectorSearch(db, opts, 10, undefined, "hello");
    expect(result).toEqual([]);
    db.close();
  });

  test.skipIf(!VEC_AVAILABLE)("with 384 embedding only — searches correctly", () => {
    const db = freshDb();
    const now = Date.now();
    insertItem(db, "s:1", "svc", "Title", now);
    const v384 = new Float32Array(384);
    v384[0] = 1;
    db.run(`INSERT INTO vec_items_384 (rowid, embedding) VALUES (1, vec_f32(?))`, [v384]);
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('s:1', 0, 'chunk', 1, 'm384', 384, ?)`,
      [now],
    );
    const q384 = new Float32Array(384);
    q384[0] = 1;
    const opts: HybridSearchOptions = {
      query: "test",
      limit: 10,
      embeddingModel: "m384",
      semantic: true,
      queryEmbedding: q384,
    };
    const hits = runVectorSearch(db, opts, 10, undefined, "test");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.itemId).toBe("s:1");
    db.close();
  });

  test.skipIf(!VEC_AVAILABLE)("with 1536 embedding only — searches correctly", () => {
    const db = freshDb();
    const now = Date.now();
    insertItem(db, "s:2", "svc", "Title", now);
    const v1536 = new Float32Array(1536);
    v1536[0] = 1;
    db.run(`INSERT INTO vec_items_1536 (rowid, embedding) VALUES (1, vec_f32(?))`, [v1536]);
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('s:2', 0, 'chunk', 1, 'm1536', 1536, ?)`,
      [now],
    );
    const q1536 = new Float32Array(1536);
    q1536[0] = 1;
    const opts: HybridSearchOptions = {
      query: "test",
      limit: 10,
      embeddingModel: "m384",
      embeddingModel1536: "m1536",
      semantic: true,
      queryEmbedding1536: q1536,
    };
    const hits = runVectorSearch(db, opts, 10, undefined, "test");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.itemId).toBe("s:2");
    db.close();
  });

  test.skipIf(!VEC_AVAILABLE)("queryEmbedding1536 without embeddingModel1536 — skips 1536", () => {
    // Branch: opts.queryEmbedding1536 !== undefined && opts.embeddingModel1536 !== undefined => false
    const db = freshDb();
    const now = Date.now();
    insertItem(db, "s:3", "svc", "Title", now);
    const v384 = new Float32Array(384);
    v384[0] = 1;
    db.run(`INSERT INTO vec_items_384 (rowid, embedding) VALUES (1, vec_f32(?))`, [v384]);
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('s:3', 0, 'chunk', 1, 'm384', 384, ?)`,
      [now],
    );
    const v1536 = new Float32Array(1536);
    v1536[0] = 1;
    db.run(`INSERT INTO vec_items_1536 (rowid, embedding) VALUES (2, vec_f32(?))`, [v1536]);
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('s:3', 1, 'chunk2', 2, 'm1536', 1536, ?)`,
      [now],
    );
    const q384 = new Float32Array(384);
    q384[0] = 1;
    const q1536 = new Float32Array(1536);
    q1536[0] = 1;
    // No embeddingModel1536 provided — the 1536 branch is skipped
    const opts: HybridSearchOptions = {
      query: "test",
      limit: 10,
      embeddingModel: "m384",
      // embeddingModel1536 intentionally absent
      semantic: true,
      queryEmbedding: q384,
      queryEmbedding1536: q1536,
    };
    const hits = runVectorSearch(db, opts, 10, undefined, "test");
    // Only 384 side fires; gets item s:3 from m384 model
    const ids = hits.map((h) => h.itemId);
    expect(ids).toContain("s:3");
    db.close();
  });

  test.skipIf(!VEC_AVAILABLE)("serviceFilter is forwarded to vector search", () => {
    const db = freshDb();
    const now = Date.now();
    insertItem(db, "svc:1", "svc", "Title", now);
    insertItem(db, "other:1", "other", "Title", now);
    const v384a = new Float32Array(384);
    v384a[0] = 1;
    const v384b = new Float32Array(384);
    v384b[0] = 0.99;
    db.run(`INSERT INTO vec_items_384 (rowid, embedding) VALUES (1, vec_f32(?))`, [v384a]);
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('svc:1', 0, 'chunk', 1, 'm384', 384, ?)`,
      [now],
    );
    db.run(`INSERT INTO vec_items_384 (rowid, embedding) VALUES (2, vec_f32(?))`, [v384b]);
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('other:1', 0, 'chunk2', 2, 'm384', 384, ?)`,
      [now],
    );
    const q = new Float32Array(384);
    q[0] = 1;
    const opts: HybridSearchOptions = {
      query: "test",
      limit: 10,
      embeddingModel: "m384",
      semantic: true,
      queryEmbedding: q,
    };
    const hits = runVectorSearch(db, opts, 10, "svc", "test");
    // Positive cardinality first — otherwise an empty result (a regression that drops all
    // vector hits) would still satisfy the per-hit id check below.
    expect(hits).toHaveLength(1);
    for (const h of hits) {
      expect(h.itemId).toBe("svc:1");
    }
    db.close();
  });

  test.skipIf(!VEC_AVAILABLE)("itemType filter forwarded to vector search", () => {
    const db = freshDb();
    const now = Date.now();
    // Only insert one item with type 'note'
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES ('s:note', 's', 'note', 'n', 'title', ?, ?)`,
      [now, now],
    );
    const v = new Float32Array(384);
    v[0] = 1;
    db.run(`INSERT INTO vec_items_384 (rowid, embedding) VALUES (1, vec_f32(?))`, [v]);
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('s:note', 0, 'chunk', 1, 'm1', 384, ?)`,
      [now],
    );
    const q = new Float32Array(384);
    q[0] = 1;
    const opts: HybridSearchOptions = {
      query: "test",
      limit: 10,
      embeddingModel: "m1",
      semantic: true,
      queryEmbedding: q,
      itemType: "note",
    };
    const hits = runVectorSearch(db, opts, 10, undefined, "test");
    // Positive cardinality first — `every` is vacuously true on an empty result.
    expect(hits).toHaveLength(1);
    expect(hits.every((h) => h.itemId === "s:note")).toBe(true);
    db.close();
  });

  test.skipIf(!VEC_AVAILABLE)("since filter forwarded to vector search", () => {
    const db = freshDb();
    const old = Date.now() - 200_000;
    const recent = Date.now();
    // old item
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES ('s:old', 's', 'note', 'o', 'title', ?, ?)`,
      [old, old],
    );
    // recent item
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES ('s:new', 's', 'note', 'n', 'title', ?, ?)`,
      [recent, recent],
    );
    const vold = new Float32Array(384);
    vold[0] = 0.8;
    const vnew = new Float32Array(384);
    vnew[0] = 1;
    db.run(`INSERT INTO vec_items_384 (rowid, embedding) VALUES (1, vec_f32(?))`, [vold]);
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('s:old', 0, 'chunk', 1, 'm1', 384, ?)`,
      [old],
    );
    db.run(`INSERT INTO vec_items_384 (rowid, embedding) VALUES (2, vec_f32(?))`, [vnew]);
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('s:new', 0, 'chunk', 2, 'm1', 384, ?)`,
      [recent],
    );
    const q = new Float32Array(384);
    q[0] = 1;
    const opts: HybridSearchOptions = {
      query: "test",
      limit: 10,
      embeddingModel: "m1",
      semantic: true,
      queryEmbedding: q,
      since: Date.now() - 100_000,
    };
    const hits = runVectorSearch(db, opts, 10, undefined, "test");
    const ids = hits.map((h) => h.itemId);
    expect(ids).toContain("s:new");
    expect(ids).not.toContain("s:old");
    db.close();
  });
});
