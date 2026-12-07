import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmDirWithRetry } from "../../../test/helpers/rm-dir-with-retry.ts";
import { setupDb } from "../../embedding/embedding-worker-db.ts";
import { openGatewaySqlite } from "../../platform/assemble/index-boot.ts";
import { LocalIndex } from "../local-index.ts";
import { runIndexedSchemaMigrations } from "./runner.ts";
import {
  INDEX_SCHEMA_NEWER_CODE,
  IndexSchemaNewerError,
  refuseNewerIndexSchema,
} from "./schema-refusal.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-schema-refusal-"));
});

afterEach(() => {
  rmDirWithRetry(dir);
});

/** A rollback-journal database file at `version`, closed again. */
function makeNewerIndex(path: string, version: number): void {
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = DELETE");
  db.exec(`PRAGMA user_version = ${String(version)}`);
  db.close();
}

function inspect(path: string): { journal: string; version: number; tables: string[] } {
  const db = new Database(path, { readonly: true });
  const journal = (db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
  const version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  const tables = (
    db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
  ).map((r) => r.name);
  db.close();
  return { journal, version, tables };
}

function caughtOf(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

describe("refuseNewerIndexSchema", () => {
  test("newer version is refused with both numbers", () => {
    const path = join(dir, "a.db");
    const db = new Database(path);
    db.exec("PRAGMA user_version = 120");
    const err = caughtOf(() => refuseNewerIndexSchema(db, 115));
    db.close();
    expect(err).toBeInstanceOf(IndexSchemaNewerError);
    const e = err as IndexSchemaNewerError;
    expect(e.foundVersion).toBe(120);
    expect(e.supportedVersion).toBe(115);
    expect(e.code).toBe("ERR_INDEX_SCHEMA_NEWER");
    expect(INDEX_SCHEMA_NEWER_CODE).toBe("ERR_INDEX_SCHEMA_NEWER");
    expect(e.name).toBe("IndexSchemaNewerError");
    expect(e.message).toBe(
      "ERR_INDEX_SCHEMA_NEWER: the Nimbus index uses schema V120, but this Nimbus supports up to V115. It was written by a newer Nimbus; install that version or newer. The index was not changed.",
    );
  });

  test("equal version is accepted", () => {
    const db = new Database(join(dir, "b.db"));
    db.exec("PRAGMA user_version = 115");
    expect(() => refuseNewerIndexSchema(db, 115)).not.toThrow();
    db.close();
  });
});

describe("a newer index is never written", () => {
  test("runIndexedSchemaMigrations writes nothing to a newer index", () => {
    const path = join(dir, "nimbus.db");
    const backupDir = join(dir, "backups");
    makeNewerIndex(path, LocalIndex.SCHEMA_VERSION + 1);
    const db = new Database(path);
    const err = caughtOf(() =>
      runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION, { backupDir, dbPath: path }),
    );
    db.close();
    expect(err).toBeInstanceOf(IndexSchemaNewerError);
    const after = inspect(path);
    expect(after.tables).not.toContain("_schema_migrations");
    expect(after.version).toBe(LocalIndex.SCHEMA_VERSION + 1);
    expect(after.journal).toBe("delete");
    expect(existsSync(backupDir)).toBe(false);
  });

  test("openGatewaySqlite refuses before converting to WAL", () => {
    const path = join(dir, "nimbus.db");
    makeNewerIndex(path, LocalIndex.SCHEMA_VERSION + 1);
    const err = caughtOf(() => openGatewaySqlite(dir, []));
    expect(err).toBeInstanceOf(IndexSchemaNewerError);
    const after = inspect(path);
    expect(after.journal).toBe("delete");
    expect(after.version).toBe(LocalIndex.SCHEMA_VERSION + 1);
    expect(existsSync(join(dir, "backups"))).toBe(false);
  });

  test("embedding worker setupDb refuses before its pragmas", () => {
    const sub = join(dir, "worker");
    mkdirSync(sub);
    const path = join(sub, "nimbus.db");
    makeNewerIndex(path, LocalIndex.SCHEMA_VERSION + 1);
    const err = caughtOf(() => setupDb(path));
    expect(err).toBeInstanceOf(IndexSchemaNewerError);
    const after = inspect(path);
    expect(after.journal).toBe("delete");
    expect(after.version).toBe(LocalIndex.SCHEMA_VERSION + 1);
    expect(after.tables).not.toContain("_schema_migrations");
    expect(existsSync(join(sub, "backups"))).toBe(false);
  });
});
