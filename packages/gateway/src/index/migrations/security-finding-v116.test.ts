import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../local-index.ts";
import { maxRegisteredIndexedSchemaVersion, runIndexedSchemaMigrations } from "./runner.ts";
import { STEPS_V114_PLUS } from "./steps-v114-plus.ts";

const FINDING_COLUMNS = [
  "item_id",
  "source",
  "kind",
  "severity",
  "raw_severity",
  "status",
  "raw_status",
  "package",
  "package_version",
  "fixed_version",
  "repo_urn",
  "project_ref",
  "file_path",
  "line",
  "rule",
  "confidence",
  "exploit_signal",
  "dedupe_key",
  "first_seen",
  "last_seen",
  "resolved_at",
];

function columns(db: Database, table: string): string[] {
  return (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
}

describe("V116 security_finding (Phase 12, normalized security findings)", () => {
  test("migrating a V115 database to V116 creates both tables and their indexes", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 115);
    expect(columns(db, "security_finding")).toEqual([]);
    runIndexedSchemaMigrations(db, 116);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 116 });
    expect(columns(db, "security_finding")).toEqual(FINDING_COLUMNS);
    expect(columns(db, "security_finding_advisory")).toEqual(["item_id", "advisory_id"]);
    const indexes = (
      db
        .query("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_security_%'")
        .all() as Array<{ name: string }>
    )
      .map((r) => r.name)
      .sort();
    expect(indexes).toEqual([
      "idx_security_finding_advisory_id",
      "idx_security_finding_package",
      "idx_security_finding_project",
      "idx_security_finding_repo",
    ]);
    db.close();
  });

  test("V116 is a registered step in STEPS_V114_PLUS (the schema pins live in the newest step's test)", () => {
    expect(STEPS_V114_PLUS.some((s) => s.fromVersion === 115 && s.toVersion === 116)).toBe(true);
    expect(maxRegisteredIndexedSchemaVersion()).toBeGreaterThanOrEqual(116);
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(116);
  });
});
