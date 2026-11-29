import { describe, expect, test } from "bun:test";
import { buildMinimalDb, stampVersion } from "./repair.test-helpers.ts";
import { repairIndex } from "./repair.ts";

/**
 * Each vec table allocates its own rowids, so a chunk references a vec row only within its own
 * dimension. A 384 chunk pointing at rowid 1 must not keep an orphaned vec_items_1536 rowid 1 alive.
 */
describe("repairVecOrphans matches references per dimension", () => {
  test("a 1536 orphan sharing a rowid with a live 384 vector is deleted; the 384 row stays", () => {
    const db = buildMinimalDb();
    stampVersion(db, 0);
    db.exec("CREATE TABLE vec_items_1536 (rowid INTEGER PRIMARY KEY)");
    db.run("INSERT INTO vec_items_384 (rowid) VALUES (1)");
    db.run("INSERT INTO vec_items_1536 (rowid) VALUES (1)");
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims)
       VALUES ('i1', 0, 'text', 1, 'minilm', 384)`,
    );

    const report = repairIndex(db, 0);

    const outcome = report.outcomes.find((o) => o.action === "vec_orphan_delete");
    expect(outcome?.status).toBe("applied");
    expect(outcome?.detail).toContain("1 orphaned vec row(s)");
    expect(db.query("SELECT rowid FROM vec_items_384").all()).toEqual([{ rowid: 1 }]);
    expect(db.query("SELECT COUNT(*) AS c FROM vec_items_1536").get()).toEqual({ c: 0 });
    db.close();
  });
});
