import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../local-index.ts";
import { maxRegisteredIndexedSchemaVersion, runIndexedSchemaMigrations } from "./runner.ts";

test("the schema constant and the registered chain reach 121", () => {
  expect(CURRENT_SCHEMA_VERSION).toBe(121);
  expect(maxRegisteredIndexedSchemaVersion()).toBe(121);
});

test("a DB at 120 upgrades to 121 and gets the honeytoken tables; one open alert per place", () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 120);
  runIndexedSchemaMigrations(db, 121);
  const insert = (acked: number | null): void => {
    db.run(
      "INSERT INTO honeytoken_alert (honeytoken_id, place, detail, first_seen_at, last_seen_at, acked_at) VALUES ('a', 'ipc', 'x', 1, 1, ?)",
      [acked],
    );
  };
  insert(5);
  insert(null);
  expect(() => insert(null)).toThrow("UNIQUE");
  expect(() =>
    db.run(
      "INSERT INTO honeytoken (id, kind, file, planted_at, salt_check) VALUES ('a', 'gcp', 'f', 1, x'00')",
    ),
  ).toThrow("CHECK");
  db.close();
});
