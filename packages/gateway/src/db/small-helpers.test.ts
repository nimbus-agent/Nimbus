import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { insertAll } from "./insert-all.ts";
import { readOnce } from "./read-once.ts";
import { sqlPlaceholders } from "./sql-placeholders.ts";
import { tableExists } from "./table-exists.ts";

function withTable(): Database {
  const db = new Database(":memory:");
  db.run('CREATE TABLE "odd name" (id INTEGER PRIMARY KEY, "a b" TEXT)');
  return db;
}

test("insertAll and readOnce leave no statement open, after a failure too", () => {
  const db = withTable();
  insertAll(
    db,
    "odd name",
    ["id", "a b"],
    [
      [1, "x"],
      [2, null],
    ],
  );
  expect(() => insertAll(db, "odd name", ["id", "a b"], [[1, "again"]])).toThrow(/UNIQUE/);
  expect(readOnce<{ id: number }>(db, 'SELECT id FROM "odd name" WHERE id > ?', 1)).toEqual([
    { id: 2 },
  ]);
  expect(() => readOnce(db, "SELECT abs(-9223372036854775807 - 1)")).toThrow();
  db.close(true);
});

test("tableExists knows tables by their exact name", () => {
  const db = withTable();
  expect(tableExists(db, "odd name")).toBe(true);
  expect(tableExists(db, "odd")).toBe(false);
});

test("sqlPlaceholders", () => {
  expect([0, 1, 3].map(sqlPlaceholders)).toEqual(["", "?", "?, ?, ?"]);
});
