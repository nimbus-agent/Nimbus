import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { runIndexedSchemaMigrations } from "./runner.ts";

test("V130 adds the table for the owner's mark; a second run keeps what is in it", () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 129);
  const tables = (): unknown[] =>
    db.query("SELECT name FROM sqlite_master WHERE name = 'incident_cause'").all();
  expect(tables()).toEqual([]);

  runIndexedSchemaMigrations(db, 130);
  expect(tables()).toHaveLength(1);
  db.run("PRAGMA foreign_keys = OFF");
  db.run("INSERT INTO incident_cause VALUES ('inc_1', 1, 'none', NULL, 5)");
  db.run("PRAGMA user_version = 129");
  runIndexedSchemaMigrations(db, 130);
  expect(db.query("SELECT record_id, verdict FROM incident_cause").all()).toEqual([
    { record_id: "inc_1", verdict: "none" },
  ]);
  db.close();
});
