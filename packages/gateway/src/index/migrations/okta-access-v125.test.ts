import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../local-index.ts";
import { maxRegisteredIndexedSchemaVersion, runIndexedSchemaMigrations } from "./runner.ts";

test("the schema constant and the registered chain reach 125", () => {
  expect(CURRENT_SCHEMA_VERSION).toBe(125);
  expect(maxRegisteredIndexedSchemaVersion()).toBe(125);
});

test("a DB at 124 upgrades to 125, where an assignment is stored once", () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 124);
  db.run("INSERT INTO identity_event (uuid, published, event_type) VALUES ('e', 1, 't')");
  runIndexedSchemaMigrations(db, 125);
  expect(db.query("SELECT uuid, origin FROM identity_event").all()).toEqual([
    { uuid: "e", origin: null },
  ]);
  const insert = (scope: string): void => {
    db.run(
      "INSERT INTO okta_access_assignment (app_id, user_id, scope, first_seen_at) VALUES ('a', 'u', ?, 1)",
      [scope],
    );
  };
  expect(() => insert("TEAM")).toThrow("CHECK");
  insert("GROUP");
  expect(() => insert("USER")).toThrow("UNIQUE");
  db.close();
});
