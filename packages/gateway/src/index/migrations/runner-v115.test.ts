import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../local-index.ts";
import { maxRegisteredIndexedSchemaVersion, runIndexedSchemaMigrations } from "./runner.ts";

function columns(db: Database): string[] {
  return (db.query("PRAGMA table_info(session_meta)").all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
}

describe("V115 session_meta (Phase 8.5, session titles and pins)", () => {
  test("the schema constant and the registered chain reach 115", () => {
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(115);
    expect(maxRegisteredIndexedSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
  });

  test("a fresh DB at 115 has session_meta with exactly its four columns", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 115);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 115 });
    expect(columns(db)).toEqual(["session_id", "title", "pinned_at", "updated_at"]);
    db.close();
  });

  test("a DB at 114 with session chunks upgrades to 115 and keeps them", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 114);
    expect(columns(db)).toEqual([]);
    db.run(
      `INSERT INTO session_memory (session_id, chunk_text, vec_rowid, role, created_at)
       VALUES ('s', 'hi', 0, 'user', 1)`,
    );
    runIndexedSchemaMigrations(db, 115);
    expect(columns(db)).toHaveLength(4);
    expect(db.query("SELECT COUNT(*) AS n FROM session_memory").get()).toEqual({ n: 1 });
    db.close();
  });

  test("rewinding user_version to 114 and re-running is a no-op", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 115);
    db.run("INSERT INTO session_meta (session_id, title, updated_at) VALUES ('s', 't', 1)");
    db.run("PRAGMA user_version = 114");
    expect(() => runIndexedSchemaMigrations(db, 115)).not.toThrow();
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 115 });
    expect(db.query("SELECT title FROM session_meta").get()).toEqual({ title: "t" });
    db.close();
  });
});
