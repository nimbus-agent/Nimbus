import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../local-index.ts";
import { maxRegisteredIndexedSchemaVersion, runIndexedSchemaMigrations } from "./runner.ts";

test("the schema constant and the registered chain reach 119", () => {
  expect(CURRENT_SCHEMA_VERSION).toBe(119);
  expect(maxRegisteredIndexedSchemaVersion()).toBe(119);
});

test("a DB at 118 upgrades to 119 with the six guard tables", () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 118);
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  const names = (
    db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
      name: string;
    }>
  ).map((r) => r.name);
  for (const t of [
    "guard_fp",
    "guard_common",
    "guard_reveal",
    "guard_allow",
    "guard_own_address",
    "guard_meta",
  ]) {
    expect(names).toContain(t);
  }
  expect(() =>
    db.run("INSERT INTO guard_fp (hash, kind, item_id) VALUES (x'00', 'ssn', 'i')"),
  ).toThrow();
  db.run("INSERT INTO guard_fp (hash, kind, item_id) VALUES (x'00', 'email', 'i')");
  db.close();
});
