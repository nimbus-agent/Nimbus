import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../local-index.ts";
import { maxRegisteredIndexedSchemaVersion, runIndexedSchemaMigrations } from "./runner.ts";

function itemColumns(db: Database): string[] {
  return (db.query("PRAGMA table_info(item)").all() as Array<{ name: string }>).map((c) => c.name);
}

function insertV112Item(db: Database, id: string, type: string, resolveKey: string | null): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, resolve_key, metadata, modified_at, synced_at)
     VALUES (?, 'github', ?, ?, 't', ?, '{}', 1, 1)`,
    [id, type, id.slice("github:".length), resolveKey],
  );
}

describe("V113 item parent link (Phase 8.5, reviews you receive)", () => {
  test("the schema constant and the registered chain reach 113", () => {
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(113);
    expect(maxRegisteredIndexedSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
  });

  test("a fresh DB at 113 has item.parent_item_id and idx_item_parent", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 113);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 113 });
    expect(itemColumns(db)).toContain("parent_item_id");
    const idx = db
      .query("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_item_parent'")
      .get() as { sql: string } | null;
    expect(idx).not.toBeNull();
    expect(idx?.sql.replaceAll(/\s+/g, " ")).toContain("WHERE parent_item_id IS NOT NULL");
    expect(
      (db.query("PRAGMA index_info(idx_item_parent)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    ).toEqual(["parent_item_id"]);
    db.close();
  });

  test("rewinding user_version to 112 and re-running is a no-op", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 113);
    db.run("PRAGMA user_version = 112");
    expect(() => runIndexedSchemaMigrations(db, 113)).not.toThrow();
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 113 });
    expect(itemColumns(db).filter((c) => c === "parent_item_id")).toHaveLength(1);
    expect(
      db.query("SELECT count(*) AS n FROM sqlite_master WHERE name = 'idx_item_parent'").get(),
    ).toEqual({ n: 1 });
    expect(
      db.query("SELECT count(*) AS n FROM _schema_migrations WHERE version = 113").get(),
    ).toEqual({ n: 1 });
    db.close();
  });

  test("an existing review row's resolve_key is cleared; other rows keep theirs", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 112);
    const key = "https://github.com/acme/app/pull/7";
    insertV112Item(db, "github:acme/app#7", "pr", key);
    insertV112Item(db, "github:acme/app#7#review-1", "review", key);
    runIndexedSchemaMigrations(db, 113);
    const keys = db.query("SELECT type, resolve_key, parent_item_id FROM item ORDER BY type").all();
    expect(keys).toEqual([
      { type: "pr", resolve_key: key, parent_item_id: null },
      { type: "review", resolve_key: null, parent_item_id: null },
    ]);
    // Re-running the step over the migrated rows changes nothing.
    db.run("PRAGMA user_version = 112");
    runIndexedSchemaMigrations(db, 113);
    expect(
      db.query("SELECT type, resolve_key, parent_item_id FROM item ORDER BY type").all(),
    ).toEqual(keys);
    db.close();
  });
});
