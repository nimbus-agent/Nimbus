import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { runIndexedSchemaMigrations } from "./runner.ts";

describe("V112 item ref lookup indexes (Phase 8.5)", () => {
  test("V112 creates idx_item_ref_branch and idx_item_ref_number", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 112);
    const names = (
      db.query("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(names).toContain("idx_item_ref_branch");
    expect(names).toContain("idx_item_ref_number");
  });

  test("V112 upgrades a v111 DB holding dirty metadata", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 111);
    const metas: Array<string | null> = [
      "{not json",
      null,
      "[1,2]",
      '{"number":"7","repo":"a/b"}',
      '{"branch":"main","repo":"a/b"}',
    ];
    metas.forEach((m, i) => {
      db.run(
        "INSERT INTO item (id, service, type, external_id, title, metadata, modified_at, synced_at) VALUES (?, 'github', 'pr', ?, 't', ?, 1, 1)",
        [`id${i}`, `e${i}`, m],
      );
    });
    expect(() => runIndexedSchemaMigrations(db, 112)).not.toThrow();
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 112 });
  });
});
