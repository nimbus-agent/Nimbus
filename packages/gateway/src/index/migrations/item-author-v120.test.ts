import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../local-index.ts";
import { maxRegisteredIndexedSchemaVersion, runIndexedSchemaMigrations } from "./runner.ts";

// `people.get` counted a person's items with a full scan of `item`; the person linker and prune
// read the same column. V120 indexes it, partially, since most items carry no author.

const QUERIES: readonly string[] = [
  "SELECT COUNT(*) as c FROM item WHERE author_id = ?",
  "UPDATE item SET author_id = ? WHERE author_id = ?",
  // prune's whole statement, so the index is checked inside the NOT IN materialisation.
  "DELETE FROM person WHERE id NOT IN (SELECT DISTINCT author_id FROM item WHERE author_id IS NOT NULL)",
];

test("the schema constant and the registered chain reach 120", () => {
  expect(CURRENT_SCHEMA_VERSION).toBe(120);
  expect(maxRegisteredIndexedSchemaVersion()).toBe(120);
});

test("a DB at 119 upgrades to 120, and every author_id read uses the index", () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 119);
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  const idx = db
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'item' AND name = 'idx_item_author_id'",
    )
    .get();
  expect(idx).not.toBeNull();
  for (const sql of QUERIES) {
    const binds = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => "p");
    const plan = (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...binds) as Array<{ detail: string }>)
      .map((r) => r.detail)
      .join(" | ");
    expect(plan).toContain("idx_item_author_id");
  }
  db.close();
});
