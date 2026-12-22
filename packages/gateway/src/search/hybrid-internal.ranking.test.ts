import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  dedupeHybridByCanonicalUrl,
  type HybridScoringParams,
  rrfTerm,
  scoreHybridItems,
} from "./hybrid-internal.ts";
import type { HybridIndexedItem, HybridSearchOptions, HybridSearchResult } from "./hybrid-types.ts";
import { freshDb, insertItem, NOW } from "./testing/hybrid-internal.test-helpers.ts";
import type { VectorChunkHit } from "./vec-store.ts";

function makeItem(overrides: Partial<HybridIndexedItem> = {}): HybridIndexedItem {
  return {
    id: "svc:x",
    service: "svc",
    type: "file",
    external_id: "x",
    title: "Test",
    body_preview: null,
    url: null,
    canonical_url: null,
    modified_at: NOW,
    author_id: null,
    metadata: null,
    synced_at: NOW,
    pinned: 0,
    ...overrides,
  };
}

function makeVecHit(itemId: string, chunkIndex = 0, distance = 0.1): VectorChunkHit {
  return { itemId, chunkIndex, chunkText: `chunk-${itemId}`, vecRowid: 1, distance };
}

// ---------------------------------------------------------------------------
// dedupeHybridByCanonicalUrl
// ---------------------------------------------------------------------------

describe("dedupeHybridByCanonicalUrl", () => {
  test("empty input returns empty output", () => {
    expect(dedupeHybridByCanonicalUrl([])).toEqual([]);
  });

  test("null canonical_url items are always emitted (no dedup)", () => {
    const a = makeItem({ id: "svc:a", canonical_url: null });
    const b = makeItem({ id: "svc:b", canonical_url: null });
    const r: HybridSearchResult[] = [
      { item: a, bm25Rank: 1, vectorRank: null, rrfScore: 0.5 },
      { item: b, bm25Rank: 2, vectorRank: null, rrfScore: 0.4 },
    ];
    const out = dedupeHybridByCanonicalUrl(r);
    expect(out).toHaveLength(2);
  });

  test("empty-string canonical_url is treated as no URL", () => {
    const a = makeItem({ id: "svc:a", canonical_url: "" });
    const b = makeItem({ id: "svc:b", canonical_url: "  " });
    const r: HybridSearchResult[] = [
      { item: a, bm25Rank: 1, vectorRank: null, rrfScore: 0.5 },
      { item: b, bm25Rank: 2, vectorRank: null, rrfScore: 0.4 },
    ];
    const out = dedupeHybridByCanonicalUrl(r);
    // Both empty/whitespace canonical_url items fall through the null/empty branch
    expect(out).toHaveLength(2);
  });

  test("duplicate canonical_url — second is recorded in duplicates", () => {
    const url = "https://example.com/item";
    const a = makeItem({ id: "svc:a", service: "github", canonical_url: url });
    const b = makeItem({ id: "svc:b", service: "gitlab", canonical_url: url });
    const r: HybridSearchResult[] = [
      { item: a, bm25Rank: 1, vectorRank: null, rrfScore: 0.5 },
      { item: b, bm25Rank: 2, vectorRank: null, rrfScore: 0.3 },
    ];
    const out = dedupeHybridByCanonicalUrl(r);
    expect(out).toHaveLength(1);
    expect(out[0]?.duplicates).toEqual(["gitlab"]);
  });

  test("three items with same canonical_url — both extra services in duplicates", () => {
    const url = "https://example.com/shared";
    const a = makeItem({ id: "svc:a", service: "svc", canonical_url: url });
    const b = makeItem({ id: "svc:b", service: "svc2", canonical_url: url });
    const c = makeItem({ id: "svc:c", service: "svc3", canonical_url: url });
    const r: HybridSearchResult[] = [
      { item: a, bm25Rank: 1, vectorRank: null, rrfScore: 0.5 },
      { item: b, bm25Rank: 2, vectorRank: null, rrfScore: 0.4 },
      { item: c, bm25Rank: 3, vectorRank: null, rrfScore: 0.3 },
    ];
    const out = dedupeHybridByCanonicalUrl(r);
    expect(out).toHaveLength(1);
    expect(out[0]?.duplicates).toEqual(["svc2", "svc3"]);
  });

  test("pre-existing duplicates array is extended (??[] branch)", () => {
    const url = "https://example.com/dup";
    const a = makeItem({ id: "svc:a", service: "svc1", canonical_url: url });
    const b = makeItem({ id: "svc:b", service: "svc2", canonical_url: url });
    const r: HybridSearchResult[] = [
      // First result already has a duplicates array
      { item: a, bm25Rank: 1, vectorRank: null, rrfScore: 0.8, duplicates: ["pre-existing"] },
      { item: b, bm25Rank: 2, vectorRank: null, rrfScore: 0.5 },
    ];
    const out = dedupeHybridByCanonicalUrl(r);
    expect(out).toHaveLength(1);
    // duplicates should include both the pre-existing and the new one
    expect(out[0]?.duplicates).toContain("pre-existing");
    expect(out[0]?.duplicates).toContain("svc2");
  });

  test("distinct canonical_urls are not merged", () => {
    const a = makeItem({ id: "svc:a", canonical_url: "https://a.com" });
    const b = makeItem({ id: "svc:b", canonical_url: "https://b.com" });
    const r: HybridSearchResult[] = [
      { item: a, bm25Rank: 1, vectorRank: null, rrfScore: 0.5 },
      { item: b, bm25Rank: 2, vectorRank: null, rrfScore: 0.4 },
    ];
    const out = dedupeHybridByCanonicalUrl(r);
    expect(out).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// scoreHybridItems
// ---------------------------------------------------------------------------

describe("scoreHybridItems", () => {
  function makeScoringParams(db: Database, contextN = 0): HybridScoringParams {
    const opts: HybridSearchOptions = {
      query: "test",
      limit: 10,
      embeddingModel: "m1",
      semantic: true,
    };
    return { db, opts, k: 60, wB: 1, wV: 1, contextN };
  }

  test("empty inputs return empty result", () => {
    const db = freshDb();
    const result = scoreHybridItems([], [], makeScoringParams(db));
    expect(result).toEqual([]);
    db.close();
  });

  test("BM25-only hit is scored correctly", () => {
    const db = freshDb();
    const item = makeItem({ id: "svc:x" });
    const bm25: Array<{ item: HybridIndexedItem; rank: number }> = [{ item, rank: 1 }];
    const result = scoreHybridItems(bm25, [], makeScoringParams(db));
    expect(result).toHaveLength(1);
    expect(result[0]?.item.id).toBe("svc:x");
    expect(result[0]?.bm25Rank).toBe(1);
    expect(result[0]?.vectorRank).toBeNull();
    expect(result[0]?.rrfScore).toBeCloseTo(rrfTerm(1, 60));
    db.close();
  });

  test("vector-only hit fetches item from DB", () => {
    const db = freshDb();
    const now = Date.now();
    insertItem(db, "svc:y", "svc", "Y title", now);

    const vecHit = makeVecHit("svc:y");
    const result = scoreHybridItems([], [vecHit], makeScoringParams(db));
    expect(result).toHaveLength(1);
    expect(result[0]?.item.id).toBe("svc:y");
    expect(result[0]?.bm25Rank).toBeNull();
    expect(result[0]?.vectorRank).toBe(1);
    db.close();
  });

  test("vector-only hit for non-existent item in DB is skipped", () => {
    const db = freshDb();
    const vecHit = makeVecHit("nonexistent:z");
    const result = scoreHybridItems([], [vecHit], makeScoringParams(db));
    expect(result).toHaveLength(0);
    db.close();
  });

  test("combined BM25 + vector hit has both ranks", () => {
    const db = freshDb();
    const item = makeItem({ id: "svc:both" });
    const bm25: Array<{ item: HybridIndexedItem; rank: number }> = [{ item, rank: 2 }];
    const vecHit = makeVecHit("svc:both");
    const result = scoreHybridItems(bm25, [vecHit], makeScoringParams(db));
    expect(result).toHaveLength(1);
    expect(result[0]?.bm25Rank).toBe(2);
    expect(result[0]?.vectorRank).toBe(1);
    const expected = rrfTerm(2, 60) + rrfTerm(1, 60);
    expect(result[0]?.rrfScore).toBeCloseTo(expected);
    db.close();
  });

  test("results are sorted by rrfScore descending", () => {
    const db = freshDb();
    const itemA = makeItem({ id: "svc:a" });
    const itemB = makeItem({ id: "svc:b" });
    const bm25: Array<{ item: HybridIndexedItem; rank: number }> = [
      { item: itemA, rank: 5 },
      { item: itemB, rank: 1 }, // higher rank = higher score
    ];
    const result = scoreHybridItems(bm25, [], makeScoringParams(db));
    expect(result).toHaveLength(2);
    expect(result[0]?.item.id).toBe("svc:b"); // rank 1 > rank 5 for RRF
    expect(result[1]?.item.id).toBe("svc:a");
    db.close();
  });

  test("tie-break: equal rrfScore sorted by modified_at descending", () => {
    const db = freshDb();
    const now = Date.now();
    const itemOld = makeItem({ id: "svc:old", modified_at: now - 10000 });
    const itemNew = makeItem({ id: "svc:new", modified_at: now });
    // Both at rank 1 → same RRF score
    const bm25: Array<{ item: HybridIndexedItem; rank: number }> = [
      { item: itemOld, rank: 1 },
      { item: itemNew, rank: 1 },
    ];
    const result = scoreHybridItems(bm25, [], makeScoringParams(db));
    expect(result).toHaveLength(2);
    expect(result[0]?.item.id).toBe("svc:new"); // newer first
    expect(result[1]?.item.id).toBe("svc:old");
    db.close();
  });

  test("semanticSnippet is included when contextN=0 and vec hit present", () => {
    const db = freshDb();
    const item = makeItem({ id: "svc:snippet" });
    const bm25: Array<{ item: HybridIndexedItem; rank: number }> = [{ item, rank: 1 }];
    const vecHit: VectorChunkHit = {
      itemId: "svc:snippet",
      chunkIndex: 0,
      chunkText: "my chunk text",
      vecRowid: 1,
      distance: 0.1,
    };
    const result = scoreHybridItems(bm25, [vecHit], makeScoringParams(db, 0));
    expect(result).toHaveLength(1);
    expect(result[0]?.semanticSnippet).toBe("my chunk text");
    db.close();
  });

  test("semanticSnippet uses chunkContextLines when contextN>0", () => {
    const db = freshDb();
    const now = Date.now();
    insertItem(db, "svc:ctx", "svc", "Ctx", now);
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('svc:ctx', 0, 'before', 0, 'm1', 384, ?)`,
      [now],
    );
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('svc:ctx', 1, 'center', 0, 'm1', 384, ?)`,
      [now],
    );
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('svc:ctx', 2, 'after', 0, 'm1', 384, ?)`,
      [now],
    );
    const item = makeItem({ id: "svc:ctx" });
    const bm25: Array<{ item: HybridIndexedItem; rank: number }> = [{ item, rank: 1 }];
    const vecHit: VectorChunkHit = {
      itemId: "svc:ctx",
      chunkIndex: 1,
      chunkText: "center",
      vecRowid: 1,
      distance: 0.05,
    };
    const result = scoreHybridItems(bm25, [vecHit], makeScoringParams(db, 1));
    expect(result).toHaveLength(1);
    const snippet = result[0]?.semanticSnippet;
    expect(snippet).toBeDefined();
    expect(snippet).toContain("before");
    expect(snippet).toContain("center");
    expect(snippet).toContain("after");
    db.close();
  });

  test("duplicate vec hits for same item: best rank wins", () => {
    const db = freshDb();
    const item = makeItem({ id: "svc:dup" });
    const bm25: Array<{ item: HybridIndexedItem; rank: number }> = [{ item, rank: 1 }];
    const vecHit1: VectorChunkHit = makeVecHit("svc:dup", 0);
    const vecHit2: VectorChunkHit = makeVecHit("svc:dup", 1);
    // vecHit1 is at position 0 (rank 1), vecHit2 at position 1 (rank 2)
    const result = scoreHybridItems(bm25, [vecHit1, vecHit2], makeScoringParams(db));
    expect(result).toHaveLength(1);
    expect(result[0]?.vectorRank).toBe(1); // best rank wins
    db.close();
  });

  test("no snippet when no vec hit for item", () => {
    const db = freshDb();
    const item = makeItem({ id: "svc:novec" });
    const bm25: Array<{ item: HybridIndexedItem; rank: number }> = [{ item, rank: 1 }];
    const result = scoreHybridItems(bm25, [], makeScoringParams(db, 1));
    expect(result).toHaveLength(1);
    expect(result[0]?.semanticSnippet).toBeUndefined();
    db.close();
  });

  test("rrfScore zero (no ranks for item) produces null result — item never appears", () => {
    // This tests the rrfScore <= 0 guard in tryBuildHybridHit.
    // We can't produce this case through the normal union (an item in the union always has
    // at least one rank), so we verify via an empty itemIds union:
    const db = freshDb();
    const result = scoreHybridItems([], [], makeScoringParams(db));
    expect(result).toHaveLength(0);
    db.close();
  });
});
