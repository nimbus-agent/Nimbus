import type { Database } from "bun:sqlite";

import { computeAuditRowHash } from "../../db/audit-chain.ts";
import { dbExec, dbStmtRun, dbTransaction } from "../../db/write.ts";
import { AUDIT_CHAIN_V18_SCHEMA_SQL } from "../audit-chain-v18-sql.ts";
import { recordMigration } from "./column-steps.ts";

/**
 * V17→V18: the `audit_log` BLAKE3 chain (`row_hash`, `prev_hash`) and the backfill that chains every existing row.
 * Kept out of `runner.ts`, which may not grow.
 */

function backfillAuditChain(db: Database): void {
  const rows = db
    .query(
      `SELECT id, action_type, hitl_status, action_json, timestamp FROM audit_log ORDER BY id ASC`,
    )
    .all() as Array<{
    id: number;
    action_type: string;
    hitl_status: string;
    action_json: string;
    timestamp: number;
  }>;
  let prev = "0".repeat(64);
  const update = db.prepare(`UPDATE audit_log SET row_hash = ?, prev_hash = ? WHERE id = ?`);
  // A statement from db.prepare() must be finalized explicitly: bun:sqlite only
  // auto-releases the db.query() cache, so an unfinalized handle makes a later
  // db.close() a silent no-op and pins the database file open (#969).
  try {
    for (const r of rows) {
      const row = computeAuditRowHash({
        prevHash: prev,
        actionType: r.action_type,
        hitlStatus: r.hitl_status,
        actionJson: r.action_json,
        timestamp: r.timestamp,
      });
      dbStmtRun(update, row, prev, r.id);
      prev = row;
    }
  } finally {
    update.finalize();
  }
}

export function migrateIndexedV17ToV18(db: Database, now: number): void {
  dbTransaction(db, () => {
    dbExec(db, AUDIT_CHAIN_V18_SCHEMA_SQL);
    backfillAuditChain(db);
    dbExec(db, "PRAGMA user_version = 18");
    recordMigration(db, 18, "audit_log BLAKE3 chain (row_hash + prev_hash) + _meta", now);
  });
}
