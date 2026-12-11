import { Database } from "bun:sqlite";
import { dirname, join } from "node:path";
import { applyWritablePragmas } from "../db/writable-pragmas.ts";
import { dbRun } from "../db/write.ts";
import { LocalIndex } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  readIndexedUserVersion,
  refuseNewerIndexFile,
  refuseNewerIndexSchema,
} from "../index/migrations/schema-refusal.ts";
import { ensureSqliteVecForConnection } from "../index/sqlite-vec-load.ts";
import { missingVecTables } from "../index/vec-tables-heal.ts";
import { ensureFullSqlite } from "../platform/sqlite-runtime.ts";

/**
 * The two sqlite-vec steps {@link setupDb} runs after the migrations. A parameter so a test can
 * reach the arms the real extension never takes on a healthy runner: vec unavailable (the handle
 * is still returned, without vector tables) and vec loaded but a table unrecoverable (refused).
 */
export interface SetupDbVecDeps {
  readonly ensureVec: (db: Database, userVersion: number) => boolean;
  readonly missingVec: (db: Database, userVersion: number) => string[];
}

const REAL_VEC_DEPS: SetupDbVecDeps = {
  ensureVec: ensureSqliteVecForConnection,
  missingVec: missingVecTables,
};

export function setupDb(dbPath: string, vec: SetupDbVecDeps = REAL_VEC_DEPS): Database {
  // A Worker is its own realm with its own `bun:sqlite`, so the main thread having installed a
  // full SQLite proves nothing here — and THIS is the connection that writes vectors. Must run
  // before the open below. No-op off darwin. See platform/sqlite-runtime.ts.
  ensureFullSqlite();
  // Named `db`, not `d`: D12's receiver pattern keys on the `db` suffix this repo uses for a
  // `Database` handle, so a one-letter binding is a handle the rule cannot see. Same shape as
  // `index/local-index.ts:279`, which routes the identical PRAGMA through `dbRun`.
  // Before the read-write open: the worker opens the same file in its own realm, and a
  // read-write open+close would checkpoint a newer index's leftover `-wal`.
  const probe = refuseNewerIndexFile(dbPath, LocalIndex.SCHEMA_VERSION);
  const db = new Database(dbPath);
  if (probe === "hot-journal") {
    // A hot rollback journal the read-only probe could not roll back: check the version here,
    // FIRST, on the writable handle (its first read is SQLite's crash recovery to the last
    // commit), before the journal-mode PRAGMA and the migrations.
    try {
      refuseNewerIndexSchema(db, LocalIndex.SCHEMA_VERSION);
    } catch (err) {
      db.close();
      throw err;
    }
  }
  applyWritablePragmas(db);
  const dir = dirname(dbPath);
  runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION, {
    backupDir: join(dir, "backups"),
    dbPath,
  });
  const userVersion = readIndexedUserVersion(db);
  const vecLoaded = vec.ensureVec(db, userVersion);
  const missingVec = vecLoaded ? vec.missingVec(db, userVersion) : [];
  if (missingVec.length > 0) {
    db.close();
    throw new Error(
      `sqlite-vec table(s) missing and could not be recreated: ${missingVec.join(", ")}`,
    );
  }
  dbRun(db, "PRAGMA foreign_keys = ON");
  return db;
}
