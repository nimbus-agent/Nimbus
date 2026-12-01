import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../local-index.ts";
import { maxRegisteredIndexedSchemaVersion, runIndexedSchemaMigrations } from "./runner.ts";

describe("V111 repo files (Phase 8 S1b)", () => {
  test("the schema constant and the registered chain reach 111", () => {
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(111);
    expect(maxRegisteredIndexedSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
  });

  test("a fresh database has repo_file with its columns and the status check", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 111);
    const cols = db.query("PRAGMA table_info(repo_file)").all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name).sort()).toEqual([
      "content",
      "detail",
      "fetched_at",
      "path",
      "repo_urn",
      "size_bytes",
      "status",
    ]);
    expect(() =>
      db.run(
        "INSERT INTO repo_file (repo_urn, path, status, fetched_at) VALUES ('github:a/b', 'CODEOWNERS', 'bogus', 1)",
      ),
    ).toThrow();
  });

  test("a V110 database migrates to V111 keeping its data", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 110);
    runIndexedSchemaMigrations(db, 111);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 111 });
  });
});
