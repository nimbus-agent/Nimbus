import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  bestVectorRanksByItem,
  chunkContextLines,
  ftsMatchQuery,
  loadBm25Hits,
  rrfTerm,
} from "./hybrid-internal.ts";
import type { HybridSearchOptions } from "./hybrid-types.ts";
import { freshDb, insertItem } from "./testing/hybrid-internal.test-helpers.ts";

// ---------------------------------------------------------------------------
// rrfTerm
// ---------------------------------------------------------------------------

describe("rrfTerm", () => {
  test("returns 1/(k+rank)", () => {
    expect(rrfTerm(1, 60)).toBeCloseTo(1 / 61);
    expect(rrfTerm(5, 60)).toBeCloseTo(1 / 65);
    expect(rrfTerm(1, 0)).toBeCloseTo(1);
  });
});

// ---------------------------------------------------------------------------
// bestVectorRanksByItem
// ---------------------------------------------------------------------------

describe("bestVectorRanksByItem", () => {
  test("empty input returns empty map", () => {
    const m = bestVectorRanksByItem([]);
    expect(m.size).toBe(0);
  });

  test("assigns 1-based ranks and picks best (lowest) rank for duplicates", () => {
    const hits = [
      { itemId: "a" },
      { itemId: "b" },
      { itemId: "a" }, // duplicate — rank 3 should NOT replace rank 1
    ];
    const m = bestVectorRanksByItem(hits);
    expect(m.get("a")).toBe(1); // first occurrence wins
    expect(m.get("b")).toBe(2);
  });

  test("handles undefined itemId via continue (sparse array slot)", () => {
    // Force an element whose itemId is undefined by casting
    const hits = [{ itemId: undefined as unknown as string }, { itemId: "c" }];
    const m = bestVectorRanksByItem(hits);
    // The undefined slot is skipped; 'c' still gets rank 2
    expect(m.has("c")).toBe(true);
    expect(m.size).toBe(1);
  });

  test("single item gets rank 1", () => {
    const m = bestVectorRanksByItem([{ itemId: "x" }]);
    expect(m.get("x")).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// chunkContextLines
// ---------------------------------------------------------------------------

describe("chunkContextLines", () => {
  test("returns [] when contextChunks rounds to 0", () => {
    const db = freshDb();
    const result = chunkContextLines(db, "any", "m1", 0, 0);
    expect(result).toEqual([]);
    db.close();
  });

  test("returns [] when contextChunks is negative (clamps to 0)", () => {
    const db = freshDb();
    const result = chunkContextLines(db, "any", "m1", 0, -5);
    expect(result).toEqual([]);
    db.close();
  });

  test("returns chunk texts for seeded chunks within window", () => {
    const db = freshDb();
    const now = Date.now();
    insertItem(db, "s:1", "svc", "Title 1", now);
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('s:1', 0, 'chunk0', 0, 'm1', 384, ?)`,
      [now],
    );
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('s:1', 1, 'chunk1', 0, 'm1', 384, ?)`,
      [now],
    );
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES ('s:1', 2, 'chunk2', 0, 'm1', 384, ?)`,
      [now],
    );
    const lines = chunkContextLines(db, "s:1", "m1", 1, 1);
    expect(lines).toEqual(["chunk0", "chunk1", "chunk2"]);
    db.close();
  });

  test("clamps context window size to max 8", () => {
    const db = freshDb();
    // With contextChunks=100, n=8, low=max(0,0-8)=0, high=0+8=8
    const result = chunkContextLines(db, "none", "m1", 0, 100);
    expect(result).toEqual([]); // no rows, but no crash
    db.close();
  });
});

// ---------------------------------------------------------------------------
// ftsMatchQuery
// ---------------------------------------------------------------------------

describe("ftsMatchQuery", () => {
  test("returns empty string for empty input", () => {
    expect(ftsMatchQuery("")).toBe("");
    expect(ftsMatchQuery("   ")).toBe("");
  });

  test("single token produces correct FTS5 expression", () => {
    const q = ftsMatchQuery("hello");
    expect(q).toBe(`(title : "hello"* OR body : "hello"*)`);
  });

  test("multi-token produces AND-joined expression", () => {
    const q = ftsMatchQuery("hello world");
    expect(q).toContain(`(title : "hello"* OR body : "hello"*)`);
    expect(q).toContain(`(title : "world"* OR body : "world"*)`);
    expect(q).toContain(" AND ");
  });

  test("escapes embedded double-quotes in tokens", () => {
    const q = ftsMatchQuery(`say "hi"`);
    // The quote inside the token should become ""
    expect(q).toContain(`"say"`);
    expect(q).toContain(`"""hi"""`);
  });
});

// ---------------------------------------------------------------------------
// loadBm25Hits
// ---------------------------------------------------------------------------

describe("loadBm25Hits", () => {
  function setupFtsDb(): Database {
    const db = freshDb();
    const now = Date.now();
    // Insert an item that will match FTS
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body, modified_at, synced_at)
       VALUES ('svc:alpha', 'svc', 'note', 'alpha', 'alpha bravo', 'body text alpha', ?, ?)`,
      [now, now],
    );
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body, modified_at, synced_at)
       VALUES ('other:beta', 'other', 'note', 'beta', 'beta gamma', 'body text beta', ?, ?)`,
      [now, now],
    );
    return db;
  }

  test("no filters — returns all matching items", () => {
    const db = setupFtsDb();
    const fts = ftsMatchQuery("alpha");
    const opts: HybridSearchOptions = { query: "alpha", limit: 10, embeddingModel: "m1" };
    const hits = loadBm25Hits(db, fts, 10, undefined, opts);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.item.id).toBe("svc:alpha");
    db.close();
  });

  test("serviceFilter filters to matching service only", () => {
    const db = setupFtsDb();
    // Use a broad FTS query that matches both items
    const fts = ftsMatchQuery("body");
    const opts: HybridSearchOptions = { query: "body", limit: 10, embeddingModel: "m1" };
    const hits = loadBm25Hits(db, fts, 10, "svc", opts);
    for (const h of hits) {
      expect(h.item.service).toBe("svc");
    }
    db.close();
  });

  test("itemType filter — returns only matching type", () => {
    const db = freshDb();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES ('s:note1', 's', 'note', 'n1', 'match text here', 'body', ?, ?)`,
      [now, now],
    );
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES ('s:task1', 's', 'task', 't1', 'match text task', 'body', ?, ?)`,
      [now, now],
    );
    const fts = ftsMatchQuery("match");
    const optsNote: HybridSearchOptions = {
      query: "match",
      limit: 10,
      embeddingModel: "m1",
      itemType: "note",
    };
    const hitsNote = loadBm25Hits(db, fts, 10, undefined, optsNote);
    for (const h of hitsNote) {
      expect(h.item.type).toBe("note");
    }
    db.close();
  });

  test("since filter — excludes old items", () => {
    const db = freshDb();
    const old = Date.now() - 100_000;
    const recent = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES ('s:old', 's', 'note', 'old', 'findme old', 'body', ?, ?)`,
      [old, old],
    );
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES ('s:new', 's', 'note', 'new', 'findme new', 'body', ?, ?)`,
      [recent, recent],
    );
    const fts = ftsMatchQuery("findme");
    const opts: HybridSearchOptions = {
      query: "findme",
      limit: 10,
      embeddingModel: "m1",
      since: Date.now() - 50_000,
    };
    const hits = loadBm25Hits(db, fts, 10, undefined, opts);
    const ids = hits.map((h) => h.item.id);
    expect(ids).toContain("s:new");
    expect(ids).not.toContain("s:old");
    db.close();
  });

  test("since=0 is a real lower bound: a negative modified_at is excluded", () => {
    const db = freshDb();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES ('s:item', 's', 'note', 'i', 'searchable item', 'body', ?, ?),
              ('s:pre1970', 's', 'note', 'p', 'searchable relic', 'body', ?, ?)`,
      [1000, 1000, -86_400_000, 1000],
    );
    const fts = ftsMatchQuery("searchable");
    const opts: HybridSearchOptions = {
      query: "searchable",
      limit: 10,
      embeddingModel: "m1",
      since: 0,
    };
    const hits = loadBm25Hits(db, fts, 10, undefined, opts);
    expect(hits.map((h) => h.item.id)).toEqual(["s:item"]);
    db.close();
  });

  test("empty itemType string is treated as no filter", () => {
    const db = freshDb();
    const now = Date.now();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES ('s:any', 's', 'note', 'a', 'queryterm anything', 'body', ?, ?)`,
      [now, now],
    );
    const fts = ftsMatchQuery("queryterm");
    const opts: HybridSearchOptions = {
      query: "queryterm",
      limit: 10,
      embeddingModel: "m1",
      itemType: "",
    };
    const hits = loadBm25Hits(db, fts, 10, undefined, opts);
    expect(hits).toHaveLength(1);
    db.close();
  });
});
