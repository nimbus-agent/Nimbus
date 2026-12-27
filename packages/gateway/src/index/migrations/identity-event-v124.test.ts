import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../local-index.ts";
import { maxRegisteredIndexedSchemaVersion, runIndexedSchemaMigrations } from "./runner.ts";

test("the schema constant and the registered chain reach 124", () => {
  expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(124);
  expect(maxRegisteredIndexedSchemaVersion()).toBeGreaterThanOrEqual(124);
});

test("a DB at 123 upgrades to 124, where an event is stored once", () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 123);
  runIndexedSchemaMigrations(db, 124);
  const insert = (): void => {
    db.run("INSERT INTO identity_event (uuid, published, event_type) VALUES ('u', 1, 't')");
  };
  insert();
  expect(insert).toThrow("UNIQUE");
  db.close();
});
