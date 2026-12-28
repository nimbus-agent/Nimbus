import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { runIndexedSchemaMigrations } from "./runner.ts";

test("a DB at 122 upgrades to 123, where an account's rows are its own", () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 122);
  runIndexedSchemaMigrations(db, 123);
  const insert = (account: string, kind: string): void => {
    db.run(
      "INSERT INTO access_principal (account, arn, aws_id, kind, name, first_seen_at) VALUES (?, 'a', 'i', ?, 'n', 1)",
      [account, kind],
    );
  };
  insert("1", "role");
  insert("2", "user");
  expect(() => insert("1", "role")).toThrow("UNIQUE");
  expect(() => insert("3", "service")).toThrow("CHECK");
  db.close();
});
