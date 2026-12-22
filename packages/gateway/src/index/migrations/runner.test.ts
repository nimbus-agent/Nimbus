/**
 * runner.test.ts — branch-coverage sweep for index/migrations/runner.ts
 *
 * Uses real in-memory bun:sqlite Databases (no mocks at the DB layer).
 * All file-system tests use os.tmpdir() paths, cleaned up in afterEach.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it, test } from "bun:test";
import { runIndexedSchemaMigrations } from "./runner.ts";
import { IndexSchemaNewerError } from "./schema-refusal.ts";
import { freshDb, migrationCount, tableNames, userVersion } from "./testing/runner.test-helpers.ts";

// ---------------------------------------------------------------------------
// runIndexedSchemaMigrations — idempotent (ver >= targetVersion)
// ---------------------------------------------------------------------------

describe("runIndexedSchemaMigrations — idempotent re-run skip", () => {
  it("does not throw when called twice at the same version", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 1);
    // second call: ver === targetVersion → early return
    expect(() => runIndexedSchemaMigrations(db, 1)).not.toThrow();
    db.close();
  });

  it("does not throw when targetVersion is 0 on an already-at-0 DB", () => {
    const db = freshDb();
    // This exercises the ver >= targetVersion early return (0 >= 0)
    // runIndexedSchemaMigrations first creates the ledger table then checks
    expect(() => runIndexedSchemaMigrations(db, 0)).not.toThrow();
    db.close();
  });

  it("calling twice with version 5 leaves DB at version 5", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 5);
    runIndexedSchemaMigrations(db, 5);
    expect(userVersion(db)).toBe(5);
    db.close();
  });

  it("a lower target after a higher one refuses the newer index (V3 found, V2 supported)", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 3);
    expect(() => runIndexedSchemaMigrations(db, 2)).toThrow(IndexSchemaNewerError);
    expect(() => runIndexedSchemaMigrations(db, 2)).toThrow(/V3.*up to V2/);
    expect(userVersion(db)).toBe(3);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// runIndexedSchemaMigrations — ledger recording
// ---------------------------------------------------------------------------

describe("runIndexedSchemaMigrations — _schema_migrations ledger", () => {
  it("creates _schema_migrations table on first call", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 1);
    expect(tableNames(db)).toContain("_schema_migrations");
    db.close();
  });

  it("records one row per applied step", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 3);
    expect(migrationCount(db)).toBe(3);
    db.close();
  });

  it("each ledger row has version, description, and applied_at > 0", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 2);
    const rows = db
      .query("SELECT version, description, applied_at FROM _schema_migrations ORDER BY version")
      .all() as Array<{ version: number; description: string; applied_at: number }>;
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row["version"]).toBeGreaterThan(0);
      expect(typeof row["description"]).toBe("string");
      expect(row["applied_at"]).toBeGreaterThan(0);
    }
    db.close();
  });

  it("INSERT OR IGNORE means re-running does not add duplicate ledger rows", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 2);
    const before = migrationCount(db);
    runIndexedSchemaMigrations(db, 2); // idempotent, no new steps
    expect(migrationCount(db)).toBe(before);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// backfillMigrationsLedger — backfill on pre-existing DB (uv > 0, no ledger rows)
// ---------------------------------------------------------------------------

describe("backfillMigrationsLedger", () => {
  it("backfills ledger when user_version > 0 and ledger is empty", () => {
    // Simulate a DB that was at V3 before the ledger existed:
    // run to v3 to build schema, then delete all ledger rows, then call again.
    const db = freshDb();
    runIndexedSchemaMigrations(db, 3);
    db.exec("DELETE FROM _schema_migrations");
    expect(migrationCount(db)).toBe(0);

    // Now run again at the same version — backfill kicks in
    runIndexedSchemaMigrations(db, 3);
    expect(migrationCount(db)).toBe(3);
    db.close();
  });

  it("skips backfill when user_version is 0", () => {
    // DB is pristine — version 0 means the backfill guard returns early
    const db = freshDb();
    runIndexedSchemaMigrations(db, 0);
    // No migrations ran so no ledger rows expected
    expect(migrationCount(db)).toBe(0);
    db.close();
  });

  it("skips backfill when ledger already has rows (c > 0 guard)", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 5);
    const before = migrationCount(db);
    // Run again — ledger already populated, should not duplicate
    runIndexedSchemaMigrations(db, 5);
    expect(migrationCount(db)).toBe(before);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// applySchemaStep — string vs string[] sql branch (via simple migrations)
// ---------------------------------------------------------------------------

describe("applySchemaStep — sql string vs string[] branch", () => {
  it("handles single-string sql (e.g. V1)", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 1);
    expect(userVersion(db)).toBe(1);
    db.close();
  });

  it("handles string-array sql (e.g. V3 uses UNIFIED_ITEM + MIGRATE_FROM_LEGACY)", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 3);
    expect(userVersion(db)).toBe(3);
    expect(tableNames(db)).toContain("item");
    db.close();
  });

  it("handles string-array sql (e.g. V26 uses OBSIDIAN_NOTES schema + seed)", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 26);
    expect(userVersion(db)).toBe(26);
    expect(tableNames(db)).toContain("obsidian_notes");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// V53 — pre-mortem theme extraction tables
// ---------------------------------------------------------------------------

test("V53 creates the four pre-mortem tables and seeds the pass-state row", () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 53);

  const tables = db
    .query(
      `SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'premortem_%' ORDER BY name`,
    )
    .all() as Array<{ name: string }>;
  expect(tables.map((t) => t.name)).toEqual([
    "premortem_pass_state",
    "premortem_theme",
    "premortem_theme_evidence",
    "premortem_watcher_proposal",
  ]);

  // Single-row watermark, seeded so the pass never has to branch on "no row yet".
  const state = db.query(`SELECT id, watermark_ms, watermark_id FROM premortem_pass_state`).all();
  expect(state).toEqual([{ id: 1, watermark_ms: 0, watermark_id: "" }]);

  db.close();
});

test("premortem_pass_state cannot hold a second row", () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 53);
  expect(() => {
    db.run(`INSERT INTO premortem_pass_state (id, watermark_ms) VALUES (2, 0)`);
  }).toThrow();
  db.close();
});

test("deleting a theme cascades its evidence", () => {
  const db = new Database(":memory:");
  // REQUIRED. SQLite defaults `foreign_keys` to OFF per connection; production
  // turns it ON in `index/local-index.ts`, but a bare `new Database` in a test
  // does not. Without this line the DELETE below leaves the evidence row and
  // this test fails while the schema is perfectly correct.
  db.run("PRAGMA foreign_keys = ON");
  runIndexedSchemaMigrations(db, 53);
  db.run(
    `INSERT INTO premortem_theme (id, service, label, normalized, status, confidence, updated_at)
     VALUES ('t1', 'acme/billing-api', 'rate limits', 'rate limits', 'extracted', 0.5, 1)`,
  );
  db.run(
    `INSERT INTO premortem_theme_evidence (theme_id, item_id, evidence_key, label, occurred_at)
     VALUES ('t1', 'jira:PROJ-1', 'jira:PROJ-1', 'PROJ-1', 1)`,
  );
  db.run(`DELETE FROM premortem_theme WHERE id = 't1'`);
  const left = db.query(`SELECT COUNT(*) AS n FROM premortem_theme_evidence`).get() as {
    n: number;
  };
  expect(left.n).toBe(0);
  db.close();
});

test("V56 adds sync_state.configured, defaulting existing rows to configured", () => {
  // DEFAULT 1 is the load-bearing part. Rows only exist for connectors the scheduler actually
  // ran, so they WERE configured; defaulting to 0 would mark every working connector on every
  // installed machine as unconfigured the moment it upgraded.
  const db = freshDb();
  runIndexedSchemaMigrations(db, 55);
  db.query(
    `INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token, depth)
     VALUES ('github', 123, NULL, 'full')`,
  ).run();

  runIndexedSchemaMigrations(db, 56);

  const cols = db.query("PRAGMA table_info(sync_state)").all() as Array<{ name: string }>;
  expect(cols.map((c) => c.name)).toContain("configured");
  const row = db.query("SELECT configured FROM sync_state WHERE connector_id = 'github'").get() as {
    configured: number;
  };
  expect(row.configured).toBe(1);
  db.close();
});
