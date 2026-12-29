import type { Database } from "bun:sqlite";
import { errorText } from "../util/error-text.ts";
import { appendAuditEntry } from "./audit-chain.ts";
import { detachLostSessionVectors, hasSessionMemory } from "./session-vectors.ts";
import { verifyIndex } from "./verify.ts";
import { dbRun, dbTransaction, escapeIdentifier } from "./write.ts";

export type RepairAction =
  | "vec_orphan_delete"
  | "fts5_rebuild"
  | "orphaned_sync_tokens_delete"
  | "foreign_key_cascade_delete";

export type RepairOutcome = {
  action: RepairAction;
  status: "applied" | "skipped" | "error";
  detail?: string;
};

export type RepairReport = {
  outcomes: RepairOutcome[];
  repairedAt: string;
};

/**
 * An item with a chunk whose vector is gone is not found by meaning, and the backfill passes over it
 * because it has a chunk. Without any chunk the backfill of the next start embeds it again. A chunk
 * whose item is gone is not touched: that is a broken foreign key, which has its own repair.
 */
function dropChunksWithoutVector(db: Database, table: string, dims: number): number {
  const items = `SELECT item_id FROM embedding_chunk
    WHERE dims = ? AND (vec_rowid IS NULL OR vec_rowid NOT IN (SELECT rowid FROM ${escapeIdentifier(table)}))
      AND item_id IN (SELECT id FROM item)`;
  const row = db.query(`SELECT COUNT(DISTINCT item_id) AS c FROM (${items})`).get(dims) as {
    c: number;
  };
  if (row.c > 0) dbRun(db, `DELETE FROM embedding_chunk WHERE item_id IN (${items})`, [dims]);
  return row.c;
}

/** Deletes the rows in one transaction, in batches that stay below SQLite's limit of bound values. */
function deleteVecRows(db: Database, table: string, rowids: readonly number[]): void {
  dbTransaction(db, () => {
    const BATCH = 999;
    for (let i = 0; i < rowids.length; i += BATCH) {
      const slice = rowids.slice(i, i + BATCH);
      const placeholders = slice.map(() => "?").join(",");
      dbRun(db, `DELETE FROM ${escapeIdentifier(table)} WHERE rowid IN (${placeholders})`, slice);
    }
  });
}

/**
 * The rows of one vector table that nothing refers to. Each vec table allocates its own rowids, so a
 * row is referenced only by a chunk of the SAME dimension: a 384 chunk's vec_rowid says nothing about
 * vec_items_1536. The conversation memory keeps its vectors in the 384 table.
 */
function orphanedVecRows(
  db: Database,
  table: "vec_items_384" | "vec_items_1536",
  dims: number,
): number[] {
  const sessions =
    dims === 384 && hasSessionMemory(db)
      ? "AND v.rowid NOT IN (SELECT vec_rowid FROM session_memory WHERE vec_rowid IS NOT NULL)"
      : "";
  const rows = db
    .query(
      `SELECT v.rowid FROM ${table} v
       WHERE v.rowid NOT IN (
         SELECT vec_rowid FROM embedding_chunk WHERE vec_rowid IS NOT NULL AND dims = ?
       ) ${sessions}`,
    )
    .all(dims) as Array<{ rowid: number }>;
  return rows.map((r) => r.rowid);
}

function repairVecOrphans(db: Database): RepairOutcome {
  const action: RepairAction = "vec_orphan_delete";
  try {
    let total = 0;
    let detached = 0;
    let toEmbed = 0;
    for (const [table, dims] of [
      ["vec_items_384", 384],
      ["vec_items_1536", 1536],
    ] as const) {
      const exists = db
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table);
      if (exists === null) {
        continue;
      }
      toEmbed += dropChunksWithoutVector(db, table, dims);
      const ids = orphanedVecRows(db, table, dims);
      total += ids.length;
      deleteVecRows(db, table, ids);
      if (dims === 384) detached = detachLostSessionVectors(db);
    }

    if (total === 0 && detached === 0 && toEmbed === 0) {
      return { action, status: "skipped", detail: "no orphaned vec rows" };
    }

    const done: string[] = [];
    if (total > 0) {
      dbRun(db, `UPDATE scheduler_state SET cursor = NULL`);
      done.push(
        `deleted ${String(total)} orphaned vec row(s); every connector now reads its source again from the start`,
      );
    }
    if (detached > 0) {
      done.push(`detached ${String(detached)} conversation entries that had lost their vector`);
    }
    if (toEmbed > 0) {
      done.push(
        `cleared ${String(toEmbed)} item(s) that had lost their vector; the next gateway start embeds them again`,
      );
    }
    return { action, status: "applied", detail: done.join("; ") };
  } catch (err) {
    return { action, status: "error", detail: errorText(err) };
  }
}

function repairFts5(db: Database): RepairOutcome {
  const action: RepairAction = "fts5_rebuild";
  try {
    dbRun(db, "INSERT INTO item_fts(item_fts) VALUES('rebuild')");
    return { action, status: "applied", detail: "item_fts rebuilt" };
  } catch (err) {
    return { action, status: "error", detail: errorText(err) };
  }
}

function repairOrphanedSyncTokens(db: Database): RepairOutcome {
  const action: RepairAction = "orphaned_sync_tokens_delete";
  try {
    const result = dbRun(
      db,
      `DELETE FROM sync_state
       WHERE connector_id NOT IN (SELECT service_id FROM scheduler_state)`,
    );
    const deleted = (result as unknown as { changes: number }).changes ?? 0;
    if (deleted === 0) {
      return { action, status: "skipped", detail: "no orphaned tokens" };
    }
    return {
      action,
      status: "applied",
      detail: `deleted ${String(deleted)} orphaned token row(s)`,
    };
  } catch (err) {
    return { action, status: "error", detail: errorText(err) };
  }
}

const NUL_CHAR = String.fromCodePoint(0);
function isUnsafeSqlIdentifier(id: string): boolean {
  return id.length === 0 || id.includes(NUL_CHAR);
}

function repairForeignKeys(db: Database): RepairOutcome {
  const action: RepairAction = "foreign_key_cascade_delete";
  try {
    dbRun(db, "PRAGMA foreign_keys = ON");
    const violations = db.query("PRAGMA foreign_key_check").all() as Array<{
      table: string;
      rowid: number;
      parent: string;
      fkid: number;
    }>;

    if (violations.length === 0) {
      return { action, status: "skipped", detail: "no FK violations" };
    }

    const byTable = new Map<string, number[]>();
    for (const v of violations) {
      const list = byTable.get(v.table) ?? [];
      list.push(v.rowid);
      byTable.set(v.table, list);
    }

    let totalDeleted = 0;
    dbTransaction(db, () => {
      for (const [table, rowids] of byTable) {
        if (isUnsafeSqlIdentifier(table)) {
          continue;
        }
        const BATCH = 999;
        for (let i = 0; i < rowids.length; i += BATCH) {
          const slice = rowids.slice(i, i + BATCH);
          const placeholders = slice.map(() => "?").join(",");
          const res = dbRun(
            db,
            `DELETE FROM ${escapeIdentifier(table)} WHERE rowid IN (${placeholders})`,
            slice as Parameters<Database["run"]>[1],
          );
          totalDeleted += (res as unknown as { changes: number }).changes ?? 0;
        }
      }
    });

    return {
      action,
      status: "applied",
      detail: `deleted ${String(totalDeleted)} row(s) with FK violations`,
    };
  } catch (err) {
    return { action, status: "error", detail: errorText(err) };
  }
}

function writeAuditEntry(db: Database, report: RepairReport): void {
  try {
    appendAuditEntry(db, {
      actionType: "db.repair",
      hitlStatus: "not_required",
      actionJson: JSON.stringify(report),
      timestamp: Date.now(),
    });
  } catch {
    /* audit failure must not prevent the repair from succeeding */
  }
}

export function repairIndex(db: Database, expectedVersion: number): RepairReport {
  const verify = verifyIndex(db, expectedVersion);
  const failLabels = new Set(
    verify.findings.filter((f) => f.status === "fail").map((f) => f.label),
  );

  const outcomes: RepairOutcome[] = [];

  if (failLabels.has("fts5_consistency")) {
    outcomes.push(repairFts5(db));
  }

  if (failLabels.has("vec_rowid_mismatch")) {
    outcomes.push(repairVecOrphans(db));
  }

  if (failLabels.has("orphaned_sync_tokens")) {
    outcomes.push(repairOrphanedSyncTokens(db));
  }

  if (failLabels.has("foreign_key_integrity")) {
    outcomes.push(repairForeignKeys(db));
  }

  if (outcomes.length === 0) {
    return { outcomes: [], repairedAt: new Date().toISOString() };
  }

  const report: RepairReport = {
    outcomes,
    repairedAt: new Date().toISOString(),
  };

  writeAuditEntry(db, report);
  return report;
}

export function formatRepairReport(report: RepairReport): string {
  if (report.outcomes.length === 0) {
    return "Nothing to repair — index is clean.";
  }
  const lines = report.outcomes.map((o) => {
    let tag: string;
    if (o.status === "applied") {
      tag = "[applied]";
    } else if (o.status === "skipped") {
      tag = "[skipped]";
    } else {
      tag = "[ error ]";
    }
    const detail = o.detail === undefined ? "" : `: ${o.detail}`;
    return `${tag} ${o.action}${detail}`;
  });
  lines.push(`\nRepaired at: ${report.repairedAt}`);
  return lines.join("\n");
}
