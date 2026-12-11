import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { buildHybridSearchOptions } from "../index/hybrid-search-options.ts";
import { buildAtClause } from "../index/item-history-at.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { isVecLoaded, tryLoadSqliteVec } from "../index/sqlite-vec-load.ts";
import { hybridSearch } from "./hybrid.ts";
import { loadBm25Hits, runVectorSearch, vectorCandidateLimit } from "./hybrid-internal.ts";
import { buildVectorChunkQuery, vectorSearchChunks } from "./vec-store.ts";

function vecAvailable(): boolean {
  const db = new Database(":memory:");
  tryLoadSqliteVec(db);
  const ok = isVecLoaded(db);
  db.close();
  return ok;
}
const VEC_AVAILABLE = vecAvailable();

const QUERY = (() => {
  const v = new Float32Array(384);
  v[0] = 1;
  return v;
})();

function put(db: Database, ext: string, title: string, at: number): void {
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: ext,
    title,
    modifiedAt: at,
    syncedAt: at,
  });
}

function fts(db: Database): Database {
  LocalIndex.ensureSchema(db);
  return db;
}

const base = { query: "payment", limit: 10, semantic: false, embeddingModel: "m" };

describe("the BM25 arm with a window", () => {
  test("loadBm25Hits with since and until returns only in-window matches", () => {
    const db = fts(new Database(":memory:"));
    for (const t of [99, 100, 150, 200, 201]) put(db, `p${t}`, "payment retry", t);
    const hits = loadBm25Hits(db, "payment", 10, undefined, { ...base, since: 100, until: 200 });
    expect(hits.map((h) => h.item.modified_at).toSorted((a, b) => a - b)).toEqual([100, 150, 200]);
    db.close();
  });

  test("the BM25 arm applies the window before its min(500, limit * 15) cap", () => {
    const db = fts(new Database(":memory:"));
    db.transaction(() => {
      for (let i = 0; i < 40; i++) put(db, `o${i}`, "payment payment payment", 10 + i);
      put(db, "in1", "payment quarterly planning review notes", 5000);
      put(db, "in2", "payment quarterly planning review notes", 5001);
    })();
    const noWindow = hybridSearch(db, { ...base, limit: 2 });
    expect(noWindow.some((r) => r.item.external_id.startsWith("in"))).toBe(false);
    const windowed = hybridSearch(db, { ...base, limit: 2, since: 5000 });
    expect(windowed.map((r) => r.item.external_id).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "in1",
      "in2",
    ]);
    db.close();
  });
});

describe("loadBm25Hits statement shape", () => {
  function capture(opts: Parameters<typeof loadBm25Hits>[4]): { sql: string; params: unknown[] } {
    const seen: { sql: string; params: unknown[] } = { sql: "", params: [] };
    const fake = {
      query: (sql: string) => ({
        all: (...params: unknown[]) => {
          seen.sql = sql;
          seen.params = params;
          return [];
        },
      }),
    } as unknown as Database;
    loadBm25Hits(fake, "payment", 4, "github", opts);
    return seen;
  }

  test("with no window the SQL has no modified_at term and the params are unchanged", () => {
    const { sql, params } = capture({ ...base, itemType: "pr" });
    expect(sql).not.toContain("modified_at <=");
    expect(sql).not.toContain("modified_at >=");
    expect(params).toEqual(["payment", "github", "pr", 60]);
  });

  test("with only until, the SQL gains one <= term and its param, ahead of the cap", () => {
    const { sql, params } = capture({ ...base, until: 777 });
    expect(sql).toContain("AND i.modified_at <= ?");
    expect(sql).not.toContain("modified_at >=");
    expect(params).toEqual(["payment", "github", 777, 60]);
  });
});

describe("buildVectorChunkQuery with a window", () => {
  test("until adds AND i.modified_at <= ? after since and before at; at's params stay last", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const at = buildAtClause(db, 1000, "i");
    const q = buildVectorChunkQuery({
      queryEmbedding: QUERY,
      model: "m",
      limit: 5,
      service: "github",
      since: 10,
      until: 20,
      at,
    });
    const sinceIdx = q.sql.indexOf("i.modified_at >= ?");
    const untilIdx = q.sql.indexOf("AND i.modified_at <= ?");
    expect(sinceIdx).toBeGreaterThan(-1);
    expect(untilIdx).toBeGreaterThan(sinceIdx);
    expect(q.sql.indexOf(at.sql)).toBeGreaterThan(untilIdx);
    expect(q.params.slice(-(at.params.length + 2))).toEqual([10, 20, ...at.params]);
    expect(q.sql).toContain("CROSS JOIN embedding_chunk");
    expect(q.sql.indexOf("CROSS JOIN item i")).toBeLessThan(untilIdx);
    db.close();
  });

  test("without since or until, the SQL and params are unchanged", () => {
    const q = buildVectorChunkQuery({ queryEmbedding: QUERY, model: "m", limit: 5, service: "g" });
    expect(q.sql).not.toContain("modified_at");
    expect(q.params).toHaveLength(4);
  });

  test("since: 0 is a bound: one >= term, its 0 param after the service param", () => {
    const zero = buildVectorChunkQuery({
      queryEmbedding: QUERY,
      model: "m",
      limit: 5,
      service: "g",
      since: 0,
    });
    expect(zero.sql).toContain("AND i.modified_at >= ?");
    expect(zero.params.slice(2)).toEqual(["m", "g", 0]);
  });
});

function seedVectors(db: Database): void {
  tryLoadSqliteVec(db);
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  const times: Array<[string, number, number]> = [
    ["near-old", 100, 0.001],
    ["mid-in", 500, 0.01],
    ["far-in", 600, 0.5],
    ["near-new", 900, 0.002],
  ];
  times.forEach(([ext, at, nearness], i) => {
    put(db, ext, `title ${ext}`, at);
    const v = new Float32Array(384);
    v[0] = 1;
    v[1] = nearness;
    db.run("INSERT INTO vec_items_384 (rowid, embedding) VALUES (?, vec_f32(?))", [i + 1, v]);
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
       VALUES (?, 0, 'c', ?, 'local:minilm', 384, 1)`,
      [`github:${ext}`, i + 1],
    );
  });
}

describe("the vector arm with a window", () => {
  test.skipIf(!VEC_AVAILABLE)("vectorSearchChunks never returns an out-of-window chunk", () => {
    const db = new Database(":memory:");
    seedVectors(db);
    const opts = { queryEmbedding: QUERY, model: "local:minilm", limit: 500 };
    expect(vectorSearchChunks(db, opts)).toHaveLength(4);
    const win = vectorSearchChunks(db, { ...opts, since: 500, until: 600 });
    expect(win.map((h) => h.itemId)).toEqual(["github:mid-in", "github:far-in"]);
    db.close();
  });

  test.skipIf(!VEC_AVAILABLE)(
    "hybridSearch never returns a vector-only hit outside the window",
    () => {
      const db = new Database(":memory:");
      seedVectors(db);
      const opts = {
        query: "zzzunmatched",
        limit: 10,
        semantic: true,
        embeddingModel: "local:minilm",
        queryEmbedding: QUERY,
      };
      expect(hybridSearch(db, opts)).toHaveLength(4);
      const win = hybridSearch(db, { ...opts, since: 500, until: 600 });
      expect(win.map((r) => r.item.external_id).toSorted((a, b) => a.localeCompare(b))).toEqual([
        "far-in",
        "mid-in",
      ]);
      db.close();
    },
  );
});

describe("vectorCandidateLimit and buildHybridSearchOptions", () => {
  test("vectorCandidateLimit is 500 when windowed at limit 1 and 10, and unchanged when not", () => {
    expect(vectorCandidateLimit(1, { pointInTime: false, windowed: true })).toBe(500);
    expect(vectorCandidateLimit(10, { pointInTime: false, windowed: true })).toBe(500);
    expect(vectorCandidateLimit(10, { pointInTime: false, windowed: false })).toBe(250);
    expect(vectorCandidateLimit(40, { pointInTime: false, windowed: false })).toBe(500);
    expect(vectorCandidateLimit(1, { pointInTime: true, windowed: false })).toBe(500);
  });

  test("sinceMs: 0 counts as windowed: the vector arm asks for the full 500 candidates", () => {
    const seen: unknown[][] = [];
    const fake = {
      query: () => ({
        all: (...params: unknown[]) => {
          seen.push(params);
          return [];
        },
      }),
    } as unknown as Database;
    const opts = { ...base, semantic: true, queryEmbedding: QUERY };
    runVectorSearch(fake, opts, 10, undefined, "payment");
    runVectorSearch(fake, { ...opts, since: 0 }, 10, undefined, "payment");
    expect(seen.map((p) => p[1])).toEqual([250, 500]);
    expect(seen[1]?.slice(2)).toEqual(["m", 0]);
  });

  test("buildHybridSearchOptions maps sinceMs and untilMs to since and until, and sets neither when absent", () => {
    const db = new Database(":memory:");
    const b = { query: "q", embeddingModel: "m", contextChunks: 2 };
    const dual = { vec384: null, vec1536: null, model1536: null } as never;
    const withWin = buildHybridSearchOptions(db, { sinceMs: 5, untilMs: 9 }, b, dual);
    expect(withWin.since).toBe(5);
    expect(withWin.until).toBe(9);
    expect(buildHybridSearchOptions(db, { sinceMs: 0 }, b, dual).since).toBe(0);
    const none = buildHybridSearchOptions(db, {}, b, dual);
    expect("since" in none).toBe(false);
    expect("until" in none).toBe(false);
    db.close();
  });
});

describe("sinceMs: 0 and a pre-1970 modified_at", () => {
  const PRE_1970 = -86_400_000;
  const dual384 = { vec384: QUERY, vec1536: null, model1536: null } as never;
  const noVec = { vec384: null, vec1536: null, model1536: null } as never;
  const b = { query: "payment", embeddingModel: "local:minilm", contextChunks: 0 };

  function seedEdge(db: Database, withVectors: boolean): void {
    if (withVectors) {
      tryLoadSqliteVec(db);
      runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    } else {
      LocalIndex.ensureSchema(db);
    }
    const rows: Array<[string, number]> = [
      ["relic", PRE_1970],
      ["fresh", 1000],
    ];
    rows.forEach(([ext, at], i) => {
      put(db, ext, `payment ${ext}`, at);
      if (!withVectors) return;
      db.run("INSERT INTO vec_items_384 (rowid, embedding) VALUES (?, vec_f32(?))", [i + 1, QUERY]);
      db.run(
        `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
         VALUES (?, 0, 'c', ?, 'local:minilm', 384, 1)`,
        [`github:${ext}`, i + 1],
      );
    });
  }

  test("the keyword-only path and the hybrid BM25 arm agree: both exclude the item", () => {
    const db = new Database(":memory:");
    seedEdge(db, false);
    const keyword = new LocalIndex(db).searchRanked({ name: "payment", limit: 10, sinceMs: 0 });
    expect(keyword.map((r) => r.modifiedAt)).toEqual([1000]);
    const hybrid = hybridSearch(db, {
      ...buildHybridSearchOptions(db, { sinceMs: 0 }, b, noVec),
      semantic: false,
    });
    expect(hybrid.map((r) => r.item.modified_at)).toEqual([1000]);
    db.close();
  });

  test.skipIf(!VEC_AVAILABLE)("the hybrid vector arm excludes it too", () => {
    const db = new Database(":memory:");
    seedEdge(db, true);
    const vecOnly = { ...b, query: "zzzunmatched" };
    const unbounded = hybridSearch(db, buildHybridSearchOptions(db, {}, vecOnly, dual384));
    expect(unbounded).toHaveLength(2);
    const windowed = hybridSearch(
      db,
      buildHybridSearchOptions(db, { sinceMs: 0 }, vecOnly, dual384),
    );
    expect(windowed.map((r) => r.item.modified_at)).toEqual([1000]);
    db.close();
  });
});
