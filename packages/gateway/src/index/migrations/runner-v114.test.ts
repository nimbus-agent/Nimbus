import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../local-index.ts";
import { maxRegisteredIndexedSchemaVersion, runIndexedSchemaMigrations } from "./runner.ts";

const DECIDED = "hitl_status IN ('approved','rejected','standing_approved')";

function insertAudit(db: Database, status: string): void {
  db.run(
    `INSERT INTO audit_log (action_type, hitl_status, action_json, timestamp)
     VALUES ('x.y', ?, '{}', 1)`,
    [status],
  );
}

describe("V114 audit decision index (Phase 8.5, consent history)", () => {
  test("the schema constant and the registered chain reach 114", () => {
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(114);
    expect(maxRegisteredIndexedSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
  });

  test("a fresh DB at 114 has idx_audit_log_decision on id, partial over the three decided statuses", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 114);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 114 });
    const idx = db
      .query(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_audit_log_decision'",
      )
      .get() as { sql: string } | null;
    expect(idx).not.toBeNull();
    expect(idx?.sql.replaceAll(/\s+/g, " ")).toContain(`WHERE ${DECIDED}`);
    expect(
      (db.query("PRAGMA index_info(idx_audit_log_decision)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    ).toEqual(["id"]);
    db.close();
  });

  test("a DB at 113 with audit rows upgrades to 114 and indexes only the decided rows", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 113);
    for (const s of ["approved", "rejected", "standing_approved", "not_required", "not_required"]) {
      insertAudit(db, s);
    }
    runIndexedSchemaMigrations(db, 114);
    expect(
      db
        .query(
          `SELECT COUNT(*) AS n FROM audit_log INDEXED BY idx_audit_log_decision WHERE ${DECIDED}`,
        )
        .get(),
    ).toEqual({ n: 3 });
    db.close();
  });

  test("rewinding user_version to 113 and re-running is a no-op", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 114);
    db.run("PRAGMA user_version = 113");
    expect(() => runIndexedSchemaMigrations(db, 114)).not.toThrow();
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 114 });
    expect(
      db
        .query("SELECT count(*) AS n FROM sqlite_master WHERE name = 'idx_audit_log_decision'")
        .get(),
    ).toEqual({ n: 1 });
    expect(
      db.query("SELECT count(*) AS n FROM _schema_migrations WHERE version = 114").get(),
    ).toEqual({ n: 1 });
    db.close();
  });

  test("V15→V16 still adds sync_state.context_window_tokens after the move", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 16);
    const cols = (db.query("PRAGMA table_info(sync_state)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(cols).toContain("context_window_tokens");
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 16 });
    db.close();
  });
});
