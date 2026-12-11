import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runIndexedSchemaMigrations } from "./runner.ts";
import { readIndexedUserVersion } from "./schema-refusal.ts";

/** Phase 9 slice 4c-2: `beforeFirstStep`, the hook the desktop rollback record hangs on. */
describe("MigrationBackupOptions.beforeFirstStep", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "nimbus-migration-backup-"));
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function dbAt(version: number): { db: Database; dbPath: string } {
    const dbPath = join(tmpDir, "nimbus.db");
    const db = new Database(dbPath);
    if (version > 0) runIndexedSchemaMigrations(db, version);
    return { db, dbPath };
  }

  it("runs once, after the backup exists and before the first step", () => {
    const { db, dbPath } = dbAt(1);
    const backupDir = join(tmpDir, "backups");
    const seen: Array<{ fromVersion: number; backupPath: string | null; schema: number }> = [];
    runIndexedSchemaMigrations(db, 9, {
      backupDir,
      dbPath,
      beforeFirstStep: (info) => {
        expect(info.backupPath === null ? false : existsSync(info.backupPath)).toBe(true);
        seen.push({ ...info, schema: readIndexedUserVersion(db) });
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.fromVersion).toBe(1);
    expect(seen[0]?.schema).toBe(1);
    expect(seen[0]?.backupPath).toStartWith(join(backupDir, "pre-migration-2-"));
    expect(readIndexedUserVersion(db)).toBe(9);
    db.close();
  });

  it("a throw stops every step: the schema is left where it was", () => {
    const { db, dbPath } = dbAt(1);
    expect(() =>
      runIndexedSchemaMigrations(db, 9, {
        backupDir: join(tmpDir, "backups"),
        dbPath,
        beforeFirstStep: () => {
          throw new Error("record refused");
        },
      }),
    ).toThrow("record refused");
    expect(readIndexedUserVersion(db)).toBe(1);
    db.close();
  });

  it("a version-0 database gets no backup and the hook still runs, with null", () => {
    const { db, dbPath } = dbAt(0);
    const backupDir = join(tmpDir, "backups");
    const seen: Array<string | null> = [];
    runIndexedSchemaMigrations(db, 3, {
      backupDir,
      dbPath,
      beforeFirstStep: ({ fromVersion, backupPath }) => {
        expect(fromVersion).toBe(0);
        seen.push(backupPath);
      },
    });
    expect(seen).toEqual([null]);
    expect(existsSync(backupDir)).toBe(false);
    db.close();
  });

  it("never runs when no step does", () => {
    const { db, dbPath } = dbAt(3);
    let calls = 0;
    runIndexedSchemaMigrations(db, 3, {
      backupDir: join(tmpDir, "backups"),
      dbPath,
      beforeFirstStep: () => {
        calls += 1;
      },
    });
    expect(calls).toBe(0);
    db.close();
  });
});
