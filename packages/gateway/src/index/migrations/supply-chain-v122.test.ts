import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../local-index.ts";
import { maxRegisteredIndexedSchemaVersion, runIndexedSchemaMigrations } from "./runner.ts";

test("the schema constant and the registered chain reach 122", () => {
  expect(CURRENT_SCHEMA_VERSION).toBe(122);
  expect(maxRegisteredIndexedSchemaVersion()).toBe(122);
});

test("a DB at 121 upgrades to 122, where a file is signed only when verified and in the log", () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 121);
  runIndexedSchemaMigrations(db, 122);
  const insert = (name: string, signed: number, state: string, logged: number): void => {
    db.run(
      "INSERT INTO sbom_artifact (repo, release_tag, name, sha256, is_signed, state, logged, checked_at) VALUES ('a/b', 'v1', ?, 'x', ?, ?, ?, 1)",
      [name, signed, state, logged],
    );
  };
  insert("logged", 1, "verified", 1);
  insert("private", 0, "verified", 0);
  expect(() => insert("a", 1, "verified", 0)).toThrow("CHECK");
  expect(() => insert("b", 1, "unverified", 1)).toThrow("CHECK");
  expect(() => insert("c", 1, "none", 0)).toThrow("CHECK");
  expect(() => db.run("UPDATE sbom_artifact SET is_signed = 1 WHERE name = 'private'")).toThrow(
    "CHECK",
  );
  db.close();
});
