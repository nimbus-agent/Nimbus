import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { repairIndex } from "./repair.ts";

/** Only what verify + the vec-orphan repair touch; both vec tables are plain tables (no sqlite-vec). */
function twoDimensionDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE item (id TEXT PRIMARY KEY);
    CREATE TABLE _schema_migrations (version INTEGER PRIMARY KEY, description TEXT NOT NULL, applied_at INTEGER NOT NULL);
    CREATE TABLE sync_state (connector_id TEXT PRIMARY KEY, last_sync_at INTEGER, next_sync_token TEXT);
    CREATE TABLE scheduler_state (service_id TEXT PRIMARY KEY, cursor TEXT);
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, action_type TEXT NOT NULL,
      hitl_status TEXT NOT NULL, action_json TEXT NOT NULL, timestamp INTEGER NOT NULL);
    CREATE TABLE vec_items_384 (rowid INTEGER PRIMARY KEY);
    CREATE TABLE vec_items_1536 (rowid INTEGER PRIMARY KEY);
    CREATE TABLE embedding_chunk (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL, chunk_text TEXT NOT NULL, vec_rowid INTEGER, model TEXT,
      dims INTEGER, embedded_at INTEGER);
    INSERT INTO vec_items_384 (rowid) VALUES (1);
    INSERT INTO vec_items_1536 (rowid) VALUES (1);
    INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims)
      VALUES ('i1', 0, 'text', 1, 'minilm', 384);
  `);
  return db;
}

/**
 * Each vec table allocates its own rowids, so a chunk references a vec row only within its own
 * dimension. A 384 chunk pointing at rowid 1 must not keep an orphaned vec_items_1536 rowid 1 alive.
 */
describe("repairVecOrphans matches references per dimension", () => {
  test("a 1536 orphan sharing a rowid with a live 384 vector is deleted; the 384 row stays", () => {
    const db = twoDimensionDb();

    const report = repairIndex(db, 0);

    const outcome = report.outcomes.find((o) => o.action === "vec_orphan_delete");
    expect(outcome?.status).toBe("applied");
    expect(outcome?.detail).toContain("1 orphaned vec row(s)");
    expect(db.query("SELECT rowid FROM vec_items_384").all()).toEqual([{ rowid: 1 }]);
    expect(db.query("SELECT COUNT(*) AS c FROM vec_items_1536").get()).toEqual({ c: 0 });
    db.close();
  });

  test("more orphans than one batch holds are all deleted", () => {
    const db = twoDimensionDb();
    db.run(`INSERT INTO vec_items_1536 (rowid)
      WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
      SELECT i FROM n`);

    const outcome = repairIndex(db, 0).outcomes.find((o) => o.action === "vec_orphan_delete");

    expect(outcome?.detail).toContain("2000 orphaned vec row(s)");
    expect(db.query("SELECT COUNT(*) AS c FROM vec_items_1536").get()).toEqual({ c: 0 });
    expect(db.query("SELECT rowid FROM vec_items_384").all()).toEqual([{ rowid: 1 }]);
    db.close();
  });
});
