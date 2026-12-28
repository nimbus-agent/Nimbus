/**
 * The migrations that cannot be a static SQL list: they count rows, probe for sqlite-vec or derive
 * DDL from the live database. Append-only, like the step table that runs them.
 */

import type { Database } from "bun:sqlite";
import { dbExec, dbTransaction } from "../../db/write.ts";
import {
  CAPTURE_DOOR_V97_COUNT_SQL,
  CAPTURE_DOOR_V97_PROBE_SQL,
  CAPTURE_REBUILD_V97_SQL,
  CONNECTOR_WRITE_DOOR_APPROVAL_V97_SQL,
} from "../agent-door-v97-sql.ts";
import { ITEM_FTS_UPDATE_TRIGGER_SQL } from "../body-store-v48-sql.ts";
import { CAPTURE_ACTION_V69_COUNT_SQL, CAPTURE_ACTION_V69_SQL } from "../capture-action-v69-sql.ts";
import {
  CAPTURE_NATIVE_V68_FINISH_SQL,
  CAPTURE_NATIVE_V68_REBUILD_DECISIONS_SQL,
  V68_EXPECTED_EVIDENCE_SQL,
} from "../capture-native-v68-sql.ts";
import {
  EMBEDDING_V6_MIGRATION_SQL,
  EMBEDDING_V6_NO_VEC_MIGRATION_SQL,
} from "../embedding-v6-sql.ts";
import {
  EXTENSION_SESSION_V10_MIGRATION_SQL,
  EXTENSION_SESSION_V10_NO_VEC_MIGRATION_SQL,
} from "../extension-session-v10-sql.ts";
import { rebuildHitlStatusTables } from "../hitl-status-v87-sql.ts";
import { RESOLVE_KEY_V52_SQL } from "../resolve-key-v52-sql.ts";
import { tryLoadSqliteVec } from "../sqlite-vec-load.ts";
import {
  VEC_ITEMS_1536_V30_NO_VEC_SQL,
  VEC_ITEMS_1536_V30_SCHEMA_SQL,
} from "../vec-items-1536-v30-sql.ts";
import { backfillResolveKey } from "./resolve-key-backfill.ts";
import { recordMigration } from "./step-helpers.ts";

/**
 * V96→V97: the per-door approval table, then the `capture` rebuild (a `legacy` flag and a CHECK that
 * lets a `rejected` action carry an error code). Counts the rows across the copy, so a lossy rebuild
 * aborts the whole step (the V69 precedent). Re-runnable: the suites rewind `user_version`, so the
 * rebuild is skipped when `legacy` already exists. Exported with an injectable statement list so a
 * test can plant a lossy copy; the caller owns the transaction.
 */
export function rebuildCaptureForV97(
  db: Database,
  statements: readonly string[] = CAPTURE_REBUILD_V97_SQL,
): void {
  const cols = db.query(CAPTURE_DOOR_V97_PROBE_SQL).all() as Array<{ name: string }>;
  if (cols.some((c) => c.name === "legacy")) return;
  const before = (db.query(CAPTURE_DOOR_V97_COUNT_SQL).get() as { n: number }).n;
  for (const sql of statements) dbExec(db, sql);
  const after = (db.query(CAPTURE_DOOR_V97_COUNT_SQL).get() as { n: number }).n;
  if (after !== before) {
    throw new Error(
      `V97: capture rebuild copied ${String(after)} rows, expected ${String(before)}`,
    );
  }
}

export function migrateIndexedV96ToV97(db: Database, now: number): void {
  dbTransaction(db, () => {
    for (const sql of CONNECTOR_WRITE_DOOR_APPROVAL_V97_SQL) dbExec(db, sql);
    rebuildCaptureForV97(db);
    dbExec(db, "PRAGMA user_version = 97");
    recordMigration(
      db,
      97,
      "agent door: per-door approval list, capture.legacy, error code on a rejected action (Phase 28 AD3a-1)",
      now,
    );
  });
}

export function migrateIndexedV5ToV6(db: Database, now: number): void {
  const vecLoaded = tryLoadSqliteVec(db);
  dbTransaction(db, () => {
    dbExec(db, vecLoaded ? EMBEDDING_V6_MIGRATION_SQL : EMBEDDING_V6_NO_VEC_MIGRATION_SQL);
    dbExec(db, "PRAGMA user_version = 6");
    recordMigration(
      db,
      6,
      vecLoaded ? "embedding_chunk + vec_items_384" : "embedding_chunk (sqlite-vec unavailable)",
      now,
    );
  });
}

function vecTableExists(db: Database): boolean {
  const row = db
    .query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vec_items_384'`)
    .get() as { 1: number } | null;
  return row !== null;
}

export function migrateIndexedV9ToV10(db: Database, now: number): void {
  const hasVec = vecTableExists(db);
  dbTransaction(db, () => {
    dbExec(
      db,
      hasVec ? EXTENSION_SESSION_V10_MIGRATION_SQL : EXTENSION_SESSION_V10_NO_VEC_MIGRATION_SQL,
    );
    dbExec(db, "PRAGMA user_version = 10");
    recordMigration(db, 10, "extension + session_memory", now);
  });
}

/**
 * V67→V68 is hand-written rather than a `simpleStep`: between the decision_record rebuild and the
 * hold table's drop it must COUNT the restored evidence, and a SQL list cannot throw on a count.
 */
export function migrateIndexedV67ToV68(db: Database, now: number): void {
  dbTransaction(db, () => {
    for (const sql of CAPTURE_NATIVE_V68_REBUILD_DECISIONS_SQL) dbExec(db, sql);
    const expected = (db.query(V68_EXPECTED_EVIDENCE_SQL).get() as { n: number }).n;
    const restored = (
      db.query("SELECT COUNT(*) AS n FROM decision_evidence").get() as { n: number }
    ).n;
    if (restored !== expected) {
      throw new Error(
        `V68: decision_evidence restore produced ${String(restored)} rows, expected ${String(expected)}`,
      );
    }
    for (const sql of CAPTURE_NATIVE_V68_FINISH_SQL) dbExec(db, sql);
    dbExec(db, "PRAGMA user_version = 68");
    recordMigration(
      db,
      68,
      "capture provenance: 'agent' sources + capture_id; captured_* relation types (v68)",
      now,
    );
  });
}

/** V68→V69 counts the rows across the rebuild, so a lossy copy aborts rather than ships (spec § 4). */
export function migrateIndexedV68ToV69(db: Database, now: number): void {
  dbTransaction(db, () => {
    const before = (db.query(CAPTURE_ACTION_V69_COUNT_SQL).get() as { n: number }).n;
    for (const sql of CAPTURE_ACTION_V69_SQL) dbExec(db, sql);
    const after = (db.query(CAPTURE_ACTION_V69_COUNT_SQL).get() as { n: number }).n;
    if (after !== before) {
      throw new Error(
        `V69: capture rebuild copied ${String(after)} rows, expected ${String(before)}`,
      );
    }
    dbExec(db, "PRAGMA user_version = 69");
    recordMigration(
      db,
      69,
      "MCP act door: capture action kind/states, expires_at/outcome_ref/error_code (v69)",
      now,
    );
  });
}

/**
 * V86→V87 is hand-written rather than a `simpleStep`: the two CHECK rebuilds derive their DDL from
 * the live tables and must re-run each table's indexes and triggers afterwards (a static SQL list
 * cannot snapshot or compare them).
 */
export function migrateIndexedV86ToV87(db: Database, now: number): void {
  dbTransaction(db, () => {
    rebuildHitlStatusTables(db);
    dbExec(db, "PRAGMA user_version = 87");
    recordMigration(
      db,
      87,
      "audit_log + egress_ledger hitl_status gains standing_approved (v87)",
      now,
    );
  });
}

export function migrateIndexedV51ToV52(db: Database, now: number): void {
  dbTransaction(db, () => {
    for (const sql of RESOLVE_KEY_V52_SQL) {
      dbExec(db, sql);
    }
    // The V48 `item_fts_update` trigger has no `OF <column>` list, so every UPDATE on `item` —
    // including this backfill's `resolve_key`-only writes — fires a full FTS5 delete+reinsert of
    // `title`/`body`. `resolve_key` is not an FTS column, so drop the trigger for the duration of
    // the backfill and recreate it VERBATIM afterwards from `ITEM_FTS_UPDATE_TRIGGER_SQL` — the
    // SAME string constant `body-store-v48-sql.ts` uses to create it — so the two can never drift.
    // Both the drop and the recreate live inside this transaction: a mid-backfill throw rolls back
    // the drop too, so a failed migration can never leave the database without its FTS update
    // trigger.
    dbExec(db, "DROP TRIGGER item_fts_update");
    backfillResolveKey(db);
    dbExec(db, ITEM_FTS_UPDATE_TRIGGER_SQL);
    dbExec(db, "PRAGMA user_version = 52");
    recordMigration(db, 52, "item.resolve_key + idx_item_resolve_key (resolve-by-URL v52)", now);
  });
}

export function migrateIndexedV29ToV30(db: Database, now: number): void {
  const hasVec = vecTableExists(db);
  const sql = hasVec ? VEC_ITEMS_1536_V30_SCHEMA_SQL : VEC_ITEMS_1536_V30_NO_VEC_SQL;
  dbTransaction(db, () => {
    if (sql.trim().length > 0) {
      dbExec(db, sql);
    }
    dbExec(db, "PRAGMA user_version = 30");
    recordMigration(
      db,
      30,
      hasVec
        ? "vec_items_1536 + dim-aware delete triggers (T6 PR 3)"
        : "vec_items_1536 (sqlite-vec unavailable, T6 PR 3)",
      now,
    );
  });
}
