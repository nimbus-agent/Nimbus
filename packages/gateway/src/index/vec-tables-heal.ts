import type { Database } from "bun:sqlite";
import { dbExec, dbRun, dbTransaction } from "../db/write.ts";
import { scrubbedPino } from "../platform/gateway-log-file.ts";
import { EMBEDDING_V6_MIGRATION_SQL } from "./embedding-v6-sql.ts";
import { VEC_ITEMS_1536_V30_SCHEMA_SQL } from "./vec-items-1536-v30-sql.ts";

const log = scrubbedPino({
  name: "vec-tables-heal",
  level: process.env["NIMBUS_LOG_LEVEL"] ?? "info",
});

/** The two vec0 tables, with the schema version that introduced each. */
const VEC_TABLES = [
  { table: "vec_items_384", dims: 384, sinceVersion: 6 },
  { table: "vec_items_1536", dims: 1536, sinceVersion: 30 },
] as const;

export type VecTablesHealOutcome = {
  /** Tables this call created. */
  readonly created: readonly string[];
  /** Tables the schema version requires that still do not exist (sqlite-vec not loaded, or create failed). */
  readonly missing: readonly string[];
};

function tableExists(db: Database, name: string): boolean {
  return (
    db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null
  );
}

/** The vec tables `userVersion` requires but the database does not have. Reads only. */
export function missingVecTables(db: Database, userVersion: number): string[] {
  return VEC_TABLES.filter((t) => userVersion >= t.sinceVersion && !tableExists(db, t.table)).map(
    (t) => t.table,
  );
}

/**
 * Recreate the vec0 tables a database should have but does not.
 *
 * V6 and V30 create them only when sqlite-vec loaded at that moment; a database migrated while it
 * was unavailable (the ledger says "sqlite-vec unavailable") never got them, and nothing created
 * them later, so every embed failed with "no such table". This is an idempotent ensure step, not a
 * migration: it reuses the V6 / V30 SQL, all `IF NOT EXISTS`, and takes no schema version.
 *
 * Chunk rows of a recreated table's dimension are deleted so the backfill re-embeds them: their
 * `vec_rowid` pointed at a row that never existed (or is NULL, from the no-vec V6 variant).
 *
 * The caller must have sqlite-vec loaded on `db`; otherwise the create fails and the table is
 * reported in `missing`.
 */
export function healVecTables(db: Database, userVersion: number): VecTablesHealOutcome {
  const absent = VEC_TABLES.filter(
    (t) => userVersion >= t.sinceVersion && !tableExists(db, t.table),
  );
  if (absent.length === 0) {
    return { created: [], missing: [] };
  }
  try {
    dbTransaction(db, () => {
      // Order matters: V30's SQL replaces the 384 delete trigger with the dim-aware one, so when
      // the database is past V30 it must be the SQL that runs, never V6's whole script (which would
      // leave the older, dim-blind trigger in place until the next V30-style rewrite).
      if (userVersion >= 30) {
        dbExec(
          db,
          "CREATE VIRTUAL TABLE IF NOT EXISTS vec_items_384 USING vec0(embedding float[384])",
        );
        dbExec(db, VEC_ITEMS_1536_V30_SCHEMA_SQL);
      } else {
        dbExec(db, EMBEDDING_V6_MIGRATION_SQL);
      }
      for (const t of absent) {
        dbRun(
          db,
          `DELETE FROM embedding_chunk WHERE dims = ? AND (vec_rowid IS NULL OR vec_rowid NOT IN (SELECT rowid FROM ${t.table}))`,
          [t.dims],
        );
      }
    });
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "could not recreate the missing sqlite-vec tables",
    );
    return { created: [], missing: absent.map((t) => t.table) };
  }
  const created = absent.map((t) => t.table);
  log.info(
    { tables: created },
    "recreated missing sqlite-vec tables (the database was migrated while sqlite-vec was unavailable); existing items will be re-embedded",
  );
  return { created, missing: [] };
}
