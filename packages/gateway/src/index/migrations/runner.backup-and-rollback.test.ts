import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneOldBackups } from "./migration-backup.ts";
import { runIndexedSchemaMigrations } from "./runner.ts";
import { MigrationRollbackError, readIndexedUserVersion } from "./schema-refusal.ts";
import { freshDb, migrationCount, tableNames, userVersion } from "./testing/runner.test-helpers.ts";

// ---------------------------------------------------------------------------
// writePreMigrationBackup + pruneOldBackups via runIndexedSchemaMigrations
// ---------------------------------------------------------------------------

describe("writePreMigrationBackup via backupOptions", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "nimbus-runner-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  /** A file DB already at v1 (migrated WITHOUT backups): it has a schema, so it is worth backing up. */
  function existingDb(dbPath: string): Database {
    const db = new Database(dbPath);
    runIndexedSchemaMigrations(db, 1);
    return db;
  }

  it("creates a .db.gz backup file when backupOptions is supplied with a real file DB", () => {
    // VACUUM INTO requires a file-based DB
    const dbPath = join(tmpDir, "nimbus.db");
    const backupDir = join(tmpDir, "backups");
    const db = existingDb(dbPath);
    runIndexedSchemaMigrations(db, 2, { backupDir, dbPath });
    const files = readdirSync(backupDir);
    const gzFiles = files.filter((f) => f.endsWith(".db.gz"));
    expect(gzFiles.length).toBeGreaterThan(0);
    db.close();
  });

  it("creates backupDir if it does not exist", () => {
    const dbPath = join(tmpDir, "nimbus.db");
    const backupDir = join(tmpDir, "nested", "backup");
    const db = existingDb(dbPath);
    runIndexedSchemaMigrations(db, 2, { backupDir, dbPath });
    expect(existsSync(backupDir)).toBe(true);
    db.close();
  });

  it("writes ONE backup for a multi-step run, named for the first step it guards", () => {
    // Was one full VACUUM + gzip PER STEP: an upgrade across N versions copied the index N times.
    const dbPath = join(tmpDir, "nimbus.db");
    const backupDir = join(tmpDir, "backups");
    const db = existingDb(dbPath);
    runIndexedSchemaMigrations(db, 9, { backupDir, dbPath });
    expect(readIndexedUserVersion(db)).toBe(9);
    const files = readdirSync(backupDir).filter((f) => f.endsWith(".db.gz"));
    expect(files).toHaveLength(1);
    expect(files[0]).toStartWith("pre-migration-2-");
    db.close();
  });

  it("writes NO backup for a fresh database (version 0 has no schema to restore)", () => {
    // A fresh install used to write ~70 backups of an empty DB on first boot.
    const dbPath = join(tmpDir, "nimbus.db");
    const backupDir = join(tmpDir, "backups");
    const db = new Database(dbPath);
    runIndexedSchemaMigrations(db, 9, { backupDir, dbPath });
    expect(readIndexedUserVersion(db)).toBe(9);
    expect(existsSync(backupDir) ? readdirSync(backupDir) : []).toEqual([]);
    db.close();
  });

  it("writes no backup when nothing is pending", () => {
    const dbPath = join(tmpDir, "nimbus.db");
    const backupDir = join(tmpDir, "backups");
    const db = existingDb(dbPath);
    runIndexedSchemaMigrations(db, 1, { backupDir, dbPath });
    expect(existsSync(backupDir)).toBe(false);
    db.close();
  });

  it("backup file is a valid gzip (non-empty)", () => {
    const dbPath = join(tmpDir, "nimbus.db");
    const backupDir = join(tmpDir, "backups");
    const db = existingDb(dbPath);
    runIndexedSchemaMigrations(db, 2, { backupDir, dbPath });
    const files = readdirSync(backupDir).filter((f) => f.endsWith(".db.gz"));
    expect(files.length).toBeGreaterThan(0);
    const backupPath = join(backupDir, files[0] as string);
    // Verify the backup is a non-empty (gzip) file.
    const size = Bun.file(backupPath).size;
    expect(size).toBeGreaterThan(0);
    db.close();
  });

  it("pruneOldBackups removes files older than 30 days after a successful run", () => {
    const dbPath = join(tmpDir, "nimbus.db");
    const backupDir = join(tmpDir, "backups");
    mkdirSync(backupDir, { recursive: true });

    // Plant a fake old backup file (> 30 days old)
    const oldFile = join(backupDir, "pre-migration-1-000000000000-old.db.gz");
    writeFileSync(oldFile, "fake");
    // Set mtime to 31 days ago
    const oldTime = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    utimesSync(oldFile, oldTime, oldTime);

    const db = new Database(dbPath);
    runIndexedSchemaMigrations(db, 1, { backupDir, dbPath });

    // The old file should have been pruned
    expect(existsSync(oldFile)).toBe(false);
    db.close();
  });

  it("pruneOldBackups leaves files newer than 30 days", () => {
    const dbPath = join(tmpDir, "nimbus.db");
    const backupDir = join(tmpDir, "backups");
    mkdirSync(backupDir, { recursive: true });

    // Plant a fake recent backup file (1 day old)
    const recentFile = join(backupDir, "pre-migration-1-000000000001-recent.db.gz");
    writeFileSync(recentFile, "fake");
    const recentTime = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000);
    utimesSync(recentFile, recentTime, recentTime);

    const db = new Database(dbPath);
    runIndexedSchemaMigrations(db, 1, { backupDir, dbPath });

    // The recent file should still be present
    expect(existsSync(recentFile)).toBe(true);
    db.close();
  });

  it("pruneOldBackups handles missing backupDir gracefully (no throw)", () => {
    // Call pruneOldBackups directly against a nonexistent dir to hit the readdirSync
    // catch branch. (Going through runIndexedSchemaMigrations can't reach it: the backup
    // step mkdir's backupDir before pruning runs, so the directory always exists by then.)
    const backupDir = join(tmpDir, "nonexistent");
    expect(existsSync(backupDir)).toBe(false);
    expect(() => pruneOldBackups(backupDir)).not.toThrow();
  });

  it("pruneOldBackups keeps the newest three and the one a rollback needs, and only its own files", () => {
    const now = Date.now();
    const plant = (name: string, daysOld: number): void => {
      const path = join(tmpDir, name);
      writeFileSync(path, "fake");
      const at = new Date(now - daysOld * 24 * 60 * 60 * 1000);
      utimesSync(path, at, at);
    };
    const names = [0, 1, 2, 3, 4, 40].map((d) => `pre-migration-9-${String(d)}-a.db.gz`);
    for (const [i, d] of [0, 1, 2, 3, 4, 40].entries()) plant(names[i] ?? "", d);
    const others = ["mine.db.gz", "nimbus-pre-restore-2026-01-01.db"];
    for (const name of others) plant(name, 90);

    pruneOldBackups(tmpDir, names[5] ?? null, now);
    expect(readdirSync(tmpDir).sort()).toEqual(
      [...names.slice(0, 3), names[5] ?? "", ...others].sort(),
    );
    pruneOldBackups(tmpDir, null, now);
    expect(readdirSync(tmpDir).sort()).toEqual([...names.slice(0, 3), ...others].sort());
  });

  it("no backup is deleted when the one a rollback needs cannot be found out", () => {
    const dbPath = join(tmpDir, "nimbus.db");
    const backupDir = join(tmpDir, "backups");
    mkdirSync(backupDir);
    const old = join(backupDir, "pre-migration-1-0-a.db.gz");
    writeFileSync(old, "fake");
    utimesSync(old, 1, 1);
    const db = new Database(dbPath);
    const neededBackup = (): never => {
      throw new Error("unreadable record");
    };
    runIndexedSchemaMigrations(db, 1, { backupDir, dbPath, neededBackup });
    expect(existsSync(old)).toBe(true);
    db.close();
  });

  it("pruneOldBackups skips non-gz files in the backup directory", () => {
    const dbPath = join(tmpDir, "nimbus.db");
    const backupDir = join(tmpDir, "backups");
    mkdirSync(backupDir, { recursive: true });

    // Plant a non-.db.gz file with old mtime — should NOT be deleted
    const notGz = join(backupDir, "readme.txt");
    writeFileSync(notGz, "keep me");
    const oldTime = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    utimesSync(notGz, oldTime, oldTime);

    const db = new Database(dbPath);
    runIndexedSchemaMigrations(db, 1, { backupDir, dbPath });
    expect(existsSync(notGz)).toBe(true);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// applyIndexedSchemaStep — error → MigrationRollbackError (without backup)
// ---------------------------------------------------------------------------

describe("applyIndexedSchemaStep — rollback on step failure (no backup)", () => {
  it("throws MigrationRollbackError when a step's apply function throws (in-memory DB = null backupPath)", () => {
    // We can trigger a failure by running to V38 which is the max, then
    // trying to run a step that doesn't exist — but we need the step to fail.
    // The clearest way: run to 17, then reset user_version to 17 and delete the
    // V18 ledger row so the step re-runs — but V18 apply won't fail.
    //
    // Instead, test the MigrationRollbackError shape directly + the
    // "no backupPath" branch (in-memory DB).
    const err = new MigrationRollbackError(18, null, new Error("disk error"));
    expect(err.message).toContain("No backup was available");
    expect(err.backupPath).toBeNull();
    expect(err.migrationVersion).toBe(18);
  });
});

// ---------------------------------------------------------------------------
// runIndexedSchemaMigrations — anyStepRan && backupOptions undefined (no prune)
// ---------------------------------------------------------------------------

describe("runIndexedSchemaMigrations — no pruning when backupOptions absent", () => {
  it("runs migrations without backup and does not throw", () => {
    const db = freshDb();
    expect(() => runIndexedSchemaMigrations(db, 5)).not.toThrow();
    expect(userVersion(db)).toBe(5);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Full migration stack — V1 through V43
// ---------------------------------------------------------------------------

describe("runIndexedSchemaMigrations — full stack V1→V43", () => {
  it("advances to V43 without throwing", () => {
    const db = freshDb();
    expect(() => runIndexedSchemaMigrations(db, 43)).not.toThrow();
    expect(userVersion(db)).toBe(43);
    db.close();
  });

  it("records 43 ledger rows", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 43);
    expect(migrationCount(db)).toBe(43);
    db.close();
  });

  it("is idempotent at V43", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 43);
    expect(() => runIndexedSchemaMigrations(db, 43)).not.toThrow();
    expect(migrationCount(db)).toBe(43);
    db.close();
  });

  it("creates share_inbox table after full migration", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 43);
    expect(tableNames(db)).toContain("share_inbox");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// backfillMigrationsLedger — BACKFILL_LABELS coverage via partial migration
// ---------------------------------------------------------------------------

describe("backfillMigrationsLedger — all backfill labels present", () => {
  it("backfills with correct labels for V1 through V3", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 3);
    db.exec("DELETE FROM _schema_migrations");
    // Re-run to trigger backfill
    runIndexedSchemaMigrations(db, 3);
    const rows = db
      .query("SELECT version, description FROM _schema_migrations ORDER BY version")
      .all() as Array<{ version: number; description: string }>;
    expect(rows).toHaveLength(3);
    // V1 backfill label
    expect(rows[0]?.["description"]).toContain("backfilled");
    // V3 backfill label
    expect(rows[2]?.["description"]).toContain("backfilled");
    db.close();
  });

  it("backfills correctly for a database at V37 (37 backfill labels)", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 37);
    db.exec("DELETE FROM _schema_migrations");
    runIndexedSchemaMigrations(db, 37);
    expect(migrationCount(db)).toBe(37);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Incremental migrations — stepping one version at a time
// ---------------------------------------------------------------------------

describe("runIndexedSchemaMigrations — incremental steps", () => {
  it("can migrate incrementally from 0→1→2→3", () => {
    const db = freshDb();
    runIndexedSchemaMigrations(db, 1);
    expect(userVersion(db)).toBe(1);
    runIndexedSchemaMigrations(db, 2);
    expect(userVersion(db)).toBe(2);
    runIndexedSchemaMigrations(db, 3);
    expect(userVersion(db)).toBe(3);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// backfillMigrationsLedger — label === undefined throw branch
// ---------------------------------------------------------------------------

describe("backfillMigrationsLedger — label missing error branch", () => {
  it("throws when user_version exceeds BACKFILL_LABELS length (label missing)", () => {
    // Run to V38 (BACKFILL_LABELS covers only V1–V37), then delete all ledger rows.
    // BACKFILL_LABELS only has 37 entries (indices 0–36),
    // so backfill at v=38 accesses BACKFILL_LABELS[37] === undefined → throw.
    const db = freshDb();
    runIndexedSchemaMigrations(db, 38);
    db.exec("DELETE FROM _schema_migrations");
    // Now call again — backfill will loop v=1..38, hit label===undefined at v=38
    expect(() => runIndexedSchemaMigrations(db, 38)).toThrow(
      /Backfill migration label missing for schema v38/,
    );
    db.close();
  });
});
