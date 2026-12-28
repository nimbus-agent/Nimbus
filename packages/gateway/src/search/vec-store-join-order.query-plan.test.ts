import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { tryLoadSqliteVec } from "../index/sqlite-vec-load.ts";
import {
  BASE_TS,
  fullSchemaDb,
  QUERY_VEC,
  seedCorpus,
  VEC_AVAILABLE,
} from "./testing/vec-store-join-order.test-helpers.ts";
import { buildVectorChunkQuery } from "./vec-store.ts";

/**
 * `EXPLAIN QUERY PLAN` rows, in the planner's own nesting/join order.
 *
 * Returns raw `detail` strings and lets callers assert STRUCTURE over them. The exact wording
 * (`SCAN x VIRTUAL TABLE INDEX 0:3{___}___`, `SEARCH ec USING INDEX ...`) has changed across
 * SQLite releases and will again; the property defended here — which relation is the outer loop,
 * and how many times the vec table is entered — has not.
 */
function planDetails(db: Database, sql: string, params: readonly unknown[]): string[] {
  const rows = db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as Array<{
    detail: string;
  }>;
  return rows.map((r) => r.detail);
}

const vecLineIndex = (details: readonly string[]): number =>
  details.findIndex((d) => d.includes("vec_items_384"));
const ecLineIndex = (details: readonly string[]): number =>
  details.findIndex((d) => /\bec\b/.test(d));

describe.skipIf(!VEC_AVAILABLE)("vectorSearchChunks — join order is pinned", () => {
  test("the vec table is entered ONCE, as the outer loop, with embedding_chunk probed per KNN row", () => {
    const db = fullSchemaDb();
    try {
      seedCorpus(db);
      const { sql, params } = buildVectorChunkQuery({
        queryEmbedding: QUERY_VEC,
        model: "local:minilm",
        limit: 25,
      });
      const details = planDetails(db, sql, params);

      const vecLines = details.filter((d) => d.includes("vec_items_384"));
      const ecLines = details.filter((d) => /\bec\b/.test(d));

      // 1. The vec0 KNN is entered EXACTLY ONCE. A second line naming it would mean the planner
      //    had re-nested it — that count is what went quadratic.
      expect(vecLines).toHaveLength(1);
      expect(ecLines).toHaveLength(1);

      // 2. It is the OUTERMOST relation. EXPLAIN QUERY PLAN lists co-level loops outermost
      //    first, so "the vec line precedes the embedding_chunk line" IS "the vec table is not
      //    the inner loop" — exactly what was false before the fix, where `SEARCH ec ...` was
      //    printed first and `SCAN vec_items_384 ...` after it.
      expect(vecLineIndex(details)).toBe(0);
      expect(vecLineIndex(details)).toBeLessThan(ecLineIndex(details));

      // 3. `embedding_chunk` is reached by an INDEXED lookup per KNN row, never a table scan.
      //    WHICH index SQLite picks is size-dependent — on a fixture this small it still prefers
      //    `idx_embedding_chunk_model`, and past a few hundred rows it switches to the V62
      //    `idx_embedding_chunk_vec_rowid` — so this asserts the shape, not the name.
      expect(ecLines[0]).toMatch(/SEARCH/);
      expect(ecLines[0]).toMatch(/INDEX/);
    } finally {
      db.close();
    }
  });

  test("it holds with every optional filter applied, including the one on `item`", () => {
    const db = fullSchemaDb();
    try {
      seedCorpus(db);
      const { sql, params } = buildVectorChunkQuery({
        queryEmbedding: QUERY_VEC,
        model: "local:minilm",
        limit: 40,
        service: "github",
        itemType: "issue",
        since: BASE_TS + 4_000,
        metadataChannelIn: ["alpha", "beta"],
      });
      const details = planDetails(db, sql, params);
      expect(details.filter((d) => d.includes("vec_items_384"))).toHaveLength(1);
      const itemAt = details.findIndex((d) => /\bi\b/.test(d));
      // `item` is filtered three ways here, which is the shape most likely to tempt the planner
      // into driving from `item` instead. It must stay inside the KNN's loop too.
      expect(vecLineIndex(details)).toBe(0);
      expect(vecLineIndex(details)).toBeLessThan(ecLineIndex(details));
      expect(vecLineIndex(details)).toBeLessThan(itemAt);
    } finally {
      db.close();
    }
  });

  test("RED-PROVES the guard: the pre-fix INNER JOIN query fails the same assertion", () => {
    const db = fullSchemaDb();
    try {
      seedCorpus(db);
      const q = new Float32Array(QUERY_VEC);
      // The shipped-before-the-fix join shape, verbatim.
      const preFixSql = `
        SELECT ec.item_id AS itemId, knn.distance AS distance
        FROM (
          SELECT rowid, distance FROM "vec_items_384" WHERE embedding MATCH ? AND k = ?
        ) knn
        INNER JOIN embedding_chunk ec ON ec.vec_rowid = knn.rowid AND ec.model = ?
        INNER JOIN item i ON i.id = ec.item_id
        WHERE 1 = 1
        ORDER BY knn.distance
      `;
      const details = planDetails(db, preFixSql, [q, 25, "local:minilm"]);
      // Without this case the guard above could be green for a reason unrelated to the fix — a
      // SQLite build that happened to choose the good order anyway would make it unfalsifiable.
      // It does not: on the unfixed query the vec table IS the inner loop, even on this fixture.
      expect(vecLineIndex(details)).toBeGreaterThan(ecLineIndex(details));
    } finally {
      db.close();
    }
  });
});

describe("V62 vec_rowid join indexes", () => {
  test("both exist after migrating to the current schema version", () => {
    const db = new Database(":memory:");
    try {
      tryLoadSqliteVec(db);
      runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
      const names = (rel: string): string[] =>
        (db.query(`PRAGMA index_list(${rel})`).all() as Array<{ name: string }>).map((r) => r.name);
      expect(names("embedding_chunk")).toContain("idx_embedding_chunk_vec_rowid");
      expect(names("session_memory")).toContain("idx_session_memory_vec_rowid");
    } finally {
      db.close();
    }
  });

  test("a database stopped at V61 does not have them — they arrived with V62", () => {
    const db = new Database(":memory:");
    try {
      tryLoadSqliteVec(db);
      runIndexedSchemaMigrations(db, 61);
      const names = (
        db.query(`PRAGMA index_list(embedding_chunk)`).all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(names).not.toContain("idx_embedding_chunk_vec_rowid");
    } finally {
      db.close();
    }
  });
});
