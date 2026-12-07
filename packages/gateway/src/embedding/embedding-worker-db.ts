import { Database } from "bun:sqlite";
import { dirname, join } from "node:path";
import { applyWritablePragmas } from "../db/writable-pragmas.ts";
import { dbRun } from "../db/write.ts";
import { LocalIndex } from "../index/local-index.ts";
import { readIndexedUserVersion, runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { refuseNewerIndexSchema } from "../index/migrations/schema-refusal.ts";
import { ensureSqliteVecForConnection } from "../index/sqlite-vec-load.ts";
import { missingVecTables } from "../index/vec-tables-heal.ts";
import { ensureFullSqlite } from "../platform/sqlite-runtime.ts";

export function setupDb(dbPath: string): Database {
  // A Worker is its own realm with its own `bun:sqlite`, so the main thread having installed a
  // full SQLite proves nothing here — and THIS is the connection that writes vectors. Must run
  // before the open below. No-op off darwin. See platform/sqlite-runtime.ts.
  ensureFullSqlite();
  // Named `db`, not `d`: D12's receiver pattern keys on the `db` suffix this repo uses for a
  // `Database` handle, so a one-letter binding is a handle the rule cannot see. Same shape as
  // `index/local-index.ts:279`, which routes the identical PRAGMA through `dbRun`.
  const db = new Database(dbPath);
  // Before the writing PRAGMAs: the worker opens the same file in its own realm, and
  // `applyWritablePragmas` would already convert a newer index's journal mode.
  try {
    refuseNewerIndexSchema(db, LocalIndex.SCHEMA_VERSION);
  } catch (err) {
    db.close();
    throw err;
  }
  applyWritablePragmas(db);
  const dir = dirname(dbPath);
  runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION, {
    backupDir: join(dir, "backups"),
    dbPath,
  });
  const userVersion = readIndexedUserVersion(db);
  const vecLoaded = ensureSqliteVecForConnection(db, userVersion);
  const missingVec = vecLoaded ? missingVecTables(db, userVersion) : [];
  if (missingVec.length > 0) {
    db.close();
    throw new Error(
      `sqlite-vec table(s) missing and could not be recreated: ${missingVec.join(", ")}`,
    );
  }
  dbRun(db, "PRAGMA foreign_keys = ON");
  return db;
}
