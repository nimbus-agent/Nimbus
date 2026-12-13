import type { Database } from "bun:sqlite";
import { dbExec, dbRun } from "../../db/write.ts";

export function recordMigration(
  db: Database,
  version: number,
  description: string,
  now: number,
): void {
  dbRun(
    db,
    `INSERT OR IGNORE INTO _schema_migrations (version, description, applied_at) VALUES (?, ?, ?)`,
    [version, description, now],
  );
}

export type IndexedSchemaStep = {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly apply: (db: Database, now: number) => void;
};

/**
 * Runs one SQL constant (or a sequence), bumps `PRAGMA user_version` to the
 * target version, and records the step in `_schema_migrations`. All three
 * operations execute in a single `db.transaction` so the migration is atomic.
 *
 * Use this from a `migrateIndexedV*` function when the step's logic doesn't
 * fit the declarative `simpleStep` shape (e.g., needs a conditional probe,
 * a runtime branch on `tryLoadSqliteVec`, or a custom data backfill alongside
 * the schema change). Otherwise, prefer `simpleStep` in `INDEXED_SCHEMA_STEPS`.
 */
export function applySchemaStep(
  db: Database,
  version: number,
  description: string,
  sql: string | readonly string[],
  now: number,
): void {
  db.transaction(() => {
    if (typeof sql === "string") {
      dbExec(db, sql);
    } else {
      for (const s of sql) {
        dbExec(db, s);
      }
    }
    dbExec(db, `PRAGMA user_version = ${String(version)}`);
    recordMigration(db, version, description, now);
  })();
}

/**
 * Build a declarative `IndexedSchemaStep` for the common "exec one (or a
 * sequence of) SQL constants" shape. Pass `sql` as `string` for single-statement
 * migrations or `readonly string[]` for two-statement ones (e.g., schema + seed).
 *
 * For migrations that need conditional probes, vec-table branching, or custom
 * data backfills, write a bespoke `migrateIndexedV*ToV*` function and reference
 * it directly in `INDEXED_SCHEMA_STEPS`.
 */
export function simpleStep(
  fromVersion: number,
  toVersion: number,
  description: string,
  sql: string | readonly string[],
): IndexedSchemaStep {
  return {
    fromVersion,
    toVersion,
    apply: (db, now) => applySchemaStep(db, toVersion, description, sql, now),
  };
}
