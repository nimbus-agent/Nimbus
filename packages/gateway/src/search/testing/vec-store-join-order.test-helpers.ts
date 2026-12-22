import { Database } from "bun:sqlite";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { isVecLoaded, tryLoadSqliteVec } from "../../index/sqlite-vec-load.ts";

/**
 * Guards for the quadratic vector-search plan (issue #1396).
 *
 * Two independent properties, because either one alone would let the defect back in:
 *
 * 1. RESULTS ARE UNCHANGED. The fix reorders a join; a reordered join can reorder ties or, if the
 *    join TYPE were fumbled, change the row set outright. Every case below recomputes the
 *    expectation with the VERBATIM pre-fix query at test time, so nothing here was written from
 *    what the new code happens to produce.
 * 2. THE PLAN IS PINNED. `EXPLAIN QUERY PLAN` is the only place this defect is visible; it can
 *    regress from a schema change or an SQLite upgrade with every other test in the repo staying
 *    green, because the query keeps returning the right answer — just thousands of times slower.
 */

function vecAvailable(): boolean {
  const db = new Database(":memory:");
  tryLoadSqliteVec(db);
  const ok = isVecLoaded(db);
  db.close();
  return ok;
}
export const VEC_AVAILABLE = vecAvailable();

/** Full current schema — the V62 join indexes exist only above V61. */
export function fullSchemaDb(): Database {
  const db = new Database(":memory:");
  tryLoadSqliteVec(db);
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

export const BASE_TS = 1_700_000_000_000;
const CHANNELS = ["alpha", "beta", "gamma"] as const;

/**
 * 40 items across two services, two types, three metadata channels and a spread of
 * `modified_at`, so every optional filter has both matching and non-matching rows to separate.
 * Distances are pairwise distinct by construction (each vector differs only in `v[1]`,
 * monotonically), so an ordering difference between the two implementations cannot hide behind a
 * tie — with equal distances a reordered join could disagree and still compare equal as a set.
 *
 * **`seedTieCorpus` below covers the opposite case, and it is the one that matters.** Distinct
 * distances make the filter cases above sharp, but they also mean those cases never enter the
 * situation where the two implementations genuinely diverged: an EXACT tie. That is covered
 * separately rather than left to this fixture's construction to exclude.
 */
export function seedCorpus(db: Database): void {
  let rowid = 0;
  for (let i = 0; i < 40; i += 1) {
    const id = `svc:${String(i)}`;
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview,
          modified_at, synced_at, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        i % 2 === 0 ? "github" : "slack",
        i % 3 === 0 ? "issue" : "message",
        String(i),
        `T${String(i)}`,
        "B",
        BASE_TS + i * 1000,
        BASE_TS,
        JSON.stringify({ channel: CHANNELS[i % 3] }),
      ],
    );
    // Two chunks on every fourth item, so `chunk_index` is exercised and a single item can
    // contribute more than one hit.
    const chunks = i % 4 === 0 ? 2 : 1;
    for (let c = 0; c < chunks; c += 1) {
      rowid += 1;
      const v = new Float32Array(384);
      v[0] = 1;
      v[1] = rowid / 128;
      db.run(`INSERT INTO vec_items_384 (rowid, embedding) VALUES (?, vec_f32(?))`, [rowid, v]);
      db.run(
        `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
         VALUES (?, ?, ?, ?, ?, 384, ?)`,
        [id, c, `chunk ${String(i)}/${String(c)}`, rowid, "local:minilm", BASE_TS],
      );
    }
  }
  // A chunk under a DIFFERENT model — must never come back for `local:minilm`.
  rowid += 1;
  const other = new Float32Array(384);
  other[0] = 1;
  other[1] = 0.0001;
  db.run(`INSERT INTO vec_items_384 (rowid, embedding) VALUES (?, vec_f32(?))`, [rowid, other]);
  db.run(
    `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
     VALUES ('svc:0', 9, 'other-model chunk', ?, 'openai:text-embedding-3-small', 384, ?)`,
    [rowid, BASE_TS],
  );
  // An ORPHAN vec row with no `embedding_chunk` row at all — dropped by the join. This is the
  // case a fumbled join TYPE (LEFT instead of CROSS/INNER) would silently start returning.
  rowid += 1;
  const orphan = new Float32Array(384);
  orphan[0] = 1;
  orphan[1] = 0.00005;
  db.run(`INSERT INTO vec_items_384 (rowid, embedding) VALUES (?, vec_f32(?))`, [rowid, orphan]);
}

export const QUERY_VEC = (() => {
  const v = new Float32Array(384);
  v[0] = 1;
  return v;
})();
