import { describe, expect, it } from "bun:test";
import { runIndexedSchemaMigrations } from "./runner.ts";
import { MigrationRollbackError } from "./schema-refusal.ts";
import { freshDb, migrationCount, tableNames, userVersion } from "./testing/runner.test-helpers.ts";

// ---------------------------------------------------------------------------
// migrateIndexedV3ToV4 — linked column already exists vs missing
// ---------------------------------------------------------------------------

describe("migrateIndexedV3ToV4 — conditional linked column", () => {
  it("creates linked column when it does not exist (normal path)", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 4);
    const cols = db.query("PRAGMA table_info(person)").all() as Array<{ name: string }>;
    expect(cols.some((c) => c["name"] === "linked")).toBe(true);
    db.close();
  });

  it("is idempotent when linked column already exists (skip ALTER branch)", () => {
    // Run to v4 once, clear ledger rows for v4, run again to exercise the
    // "personTableHasLinkedColumn → true → skip" branch
    const db = freshDb();
    runIndexedSchemaMigrations(db, 4);
    // Delete the v4 ledger row and lower user_version to 3 to re-trigger step
    db.exec("DELETE FROM _schema_migrations WHERE version = 4");
    db.exec("PRAGMA user_version = 3");
    // The column already exists; the conditional ALTER should be skipped
    expect(() => runIndexedSchemaMigrations(db, 4)).not.toThrow();
    expect(userVersion(db)).toBe(4);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// migrateIndexedV4ToV5 — bitbucket_uuid column already exists vs missing
// ---------------------------------------------------------------------------

describe("migrateIndexedV4ToV5 — conditional bitbucket_uuid column", () => {
  it("creates handle columns when they do not exist", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 5);
    const cols = db.query("PRAGMA table_info(person)").all() as Array<{ name: string }>;
    expect(cols.some((c) => c["name"] === "bitbucket_uuid")).toBe(true);
    db.close();
  });

  it("skips ALTER when bitbucket_uuid already exists", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 5);
    db.exec("DELETE FROM _schema_migrations WHERE version = 5");
    db.exec("PRAGMA user_version = 4");
    // Column already there; should skip ALTER
    expect(() => runIndexedSchemaMigrations(db, 5)).not.toThrow();
    expect(userVersion(db)).toBe(5);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// migrateIndexedV5ToV6 — vec loaded vs not loaded branch
// ---------------------------------------------------------------------------

describe("migrateIndexedV5ToV6 — sqlite-vec branch", () => {
  it("runs without throwing regardless of whether sqlite-vec is available", () => {
    const db = freshDb();
    expect(() => runIndexedSchemaMigrations(db, 6)).not.toThrow();
    expect(userVersion(db)).toBe(6);
    db.close();
  });

  it("creates embedding_chunk table", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 6);
    expect(tableNames(db)).toContain("embedding_chunk");
    db.close();
  });

  it("records a description reflecting vec availability", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 6);
    const row = db.query("SELECT description FROM _schema_migrations WHERE version = 6").get() as {
      description: string;
    } | null;
    // Description should contain either "embedding_chunk" or "sqlite-vec unavailable"
    expect(
      (row?.["description"] ?? "").includes("embedding_chunk") ||
        (row?.["description"] ?? "").includes("sqlite-vec unavailable"),
    ).toBe(true);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// migrateIndexedV9ToV10 — vec table exists vs missing branch
// ---------------------------------------------------------------------------

describe("migrateIndexedV9ToV10 — extension_session branch", () => {
  it("runs without throwing", () => {
    const db = freshDb();
    expect(() => runIndexedSchemaMigrations(db, 10)).not.toThrow();
    expect(userVersion(db)).toBe(10);
    db.close();
  });

  it("creates extension and session_memory tables", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 10);
    const names = tableNames(db);
    expect(names).toContain("extension");
    expect(names).toContain("session_memory");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// migrateIndexedV15ToV16 — context_window column already exists vs missing
// ---------------------------------------------------------------------------

describe("migrateIndexedV15ToV16 — conditional context_window_tokens column", () => {
  it("creates llm_models and context_window_tokens", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 16);
    const tables = tableNames(db);
    expect(tables).toContain("llm_models");
    const cols = db.query("PRAGMA table_info(sync_state)").all() as Array<{ name: string }>;
    expect(cols.some((c) => c["name"] === "context_window_tokens")).toBe(true);
    db.close();
  });

  it("skips ALTER when context_window_tokens already exists", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 16);
    db.exec("DELETE FROM _schema_migrations WHERE version = 16");
    db.exec("PRAGMA user_version = 15");
    // Column already exists — should skip ALTER
    expect(() => runIndexedSchemaMigrations(db, 16)).not.toThrow();
    expect(userVersion(db)).toBe(16);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// migrateIndexedV17ToV18 — audit chain backfill
// ---------------------------------------------------------------------------

describe("migrateIndexedV17ToV18 — backfillAuditChain", () => {
  it("backfills row_hash/prev_hash for existing audit_log rows", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 17);
    // Seed two audit rows before the V18 migration
    db.run(
      `INSERT INTO audit_log (action_type, hitl_status, action_json, timestamp) VALUES (?, ?, ?, ?)`,
      ["shell.run", "approved", "{}", Date.now()],
    );
    db.run(
      `INSERT INTO audit_log (action_type, hitl_status, action_json, timestamp) VALUES (?, ?, ?, ?)`,
      ["shell.run", "approved", "{}", Date.now()],
    );
    runIndexedSchemaMigrations(db, 18);
    const rows = db.query("SELECT row_hash, prev_hash FROM audit_log ORDER BY id").all() as Array<{
      row_hash: string;
      prev_hash: string;
    }>;
    expect(rows).toHaveLength(2);
    expect(rows[0]?.["row_hash"]).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[1]?.["prev_hash"]).toBe(rows[0]?.["row_hash"]);
    db.close();
  });

  it("works when audit_log is empty (no rows to backfill)", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 17);
    runIndexedSchemaMigrations(db, 18);
    const rows = db.query("SELECT * FROM audit_log").all();
    expect(rows).toHaveLength(0);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// migrateIndexedV29ToV30 — vec_items_1536 + sql.trim().length > 0 branch
// ---------------------------------------------------------------------------

describe("migrateIndexedV29ToV30 — vec_items_1536 branch", () => {
  it("runs without throwing regardless of sqlite-vec availability", () => {
    const db = freshDb();
    expect(() => runIndexedSchemaMigrations(db, 30)).not.toThrow();
    expect(userVersion(db)).toBe(30);
    db.close();
  });

  it("records V30 in _schema_migrations", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 30);
    const row = db.query("SELECT description FROM _schema_migrations WHERE version = 30").get() as {
      description: string;
    } | null;
    expect(row?.["description"]).toContain("vec_items_1536");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// applyIndexedSchemaStep — guard: currentVersion !== step.fromVersion
// ---------------------------------------------------------------------------

describe("applyIndexedSchemaStep — step skip when version mismatch", () => {
  it("skips steps whose fromVersion does not match currentVersion", () => {
    // Run from 0 to 2 — step fromVersion=0→1 runs, then 1→2 runs;
    // step fromVersion=2→3 is not run because targetVersion < 3
    const db = freshDb();
    runIndexedSchemaMigrations(db, 2);
    expect(userVersion(db)).toBe(2);
    expect(migrationCount(db)).toBe(2);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// MigrationRollbackError — backupPath null vs non-null
// ---------------------------------------------------------------------------

describe("MigrationRollbackError", () => {
  it("includes 'No backup was available' when backupPath is null", () => {
    const err = new MigrationRollbackError(5, null, new Error("underlying"));
    expect(err.message).toContain("No backup was available");
    expect(err.migrationVersion).toBe(5);
    expect(err.backupPath).toBeNull();
    expect(err.name).toBe("MigrationRollbackError");
  });

  it("includes the backup path in the message when backupPath is provided", () => {
    const err = new MigrationRollbackError(7, "/some/path.db.gz", new Error("boom"));
    expect(err.message).toContain("/some/path.db.gz");
    expect(err.migrationVersion).toBe(7);
    expect(err.backupPath).toBe("/some/path.db.gz");
    expect(err.cause).toBeInstanceOf(Error);
  });

  it("is an instanceof Error", () => {
    const err = new MigrationRollbackError(1, null, "oops");
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(MigrationRollbackError);
  });
});

// ---------------------------------------------------------------------------
// runIndexedSchemaMigrations — unsupported version error
// ---------------------------------------------------------------------------

describe("runIndexedSchemaMigrations — unsupported version error", () => {
  it("throws when targetVersion > max known step (e.g. 9999)", () => {
    const db = freshDb();
    expect(() => runIndexedSchemaMigrations(db, 9999)).toThrow(/Unsupported local index schema/);
    db.close();
  });
});
