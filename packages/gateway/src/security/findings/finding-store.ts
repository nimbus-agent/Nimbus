/** The normalized security-finding store (Phase 12), kept in step with the item index's upserts and deletes. */

import type { Database } from "bun:sqlite";
import { dbRun, dbTransaction } from "../../db/write.ts";
import { itemPrimaryKey } from "../../index/item-key.ts";
import { PROJECTED_ITEM_TYPES, projectSecurityFinding } from "./projections.ts";

const CHUNK = 500;
const PROJECTED_KEYS: ReadonlySet<string> = new Set(
  PROJECTED_ITEM_TYPES.map((t) => `${t.service}:${t.type}`),
);

const UPSERT_SQL = `INSERT INTO security_finding (
  item_id, source, kind, severity, raw_severity, status, raw_status, package, package_version,
  fixed_version, repo_urn, project_ref, file_path, line, rule, confidence, exploit_signal,
  dedupe_key, first_seen, last_seen, resolved_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(item_id) DO UPDATE SET
  source = excluded.source, kind = excluded.kind, severity = excluded.severity,
  raw_severity = excluded.raw_severity, status = excluded.status, raw_status = excluded.raw_status,
  package = excluded.package, package_version = excluded.package_version,
  fixed_version = excluded.fixed_version, repo_urn = excluded.repo_urn,
  project_ref = excluded.project_ref, file_path = excluded.file_path, line = excluded.line,
  rule = excluded.rule, confidence = excluded.confidence, exploit_signal = excluded.exploit_signal,
  dedupe_key = excluded.dedupe_key, last_seen = excluded.last_seen,
  resolved_at = CASE WHEN excluded.status = 'resolved'
                       THEN COALESCE(security_finding.resolved_at, excluded.last_seen)
                     WHEN excluded.status = 'open' THEN NULL
                     ELSE security_finding.resolved_at END`;

// `dbTransaction` nests as a SAVEPOINT inside an outer transaction, so a failed write rolls back alone.
function inTx(db: Database, fn: () => void): void {
  dbTransaction(db, fn);
}

/** Project an item and upsert (true) or, when it projects to nothing, delete its finding (false). */
export function syncSecurityFindingFromItem(
  db: Database,
  row: {
    service: string;
    type: string;
    externalId: string;
    metadata: Record<string, unknown>;
  },
  nowMs: number,
): boolean {
  // Most items belong to no scanner: skip the database entirely for them (hot path of every sync).
  if (!PROJECTED_KEYS.has(`${row.service}:${row.type}`)) return false;
  const id = itemPrimaryKey(row.service, row.externalId);
  const p = projectSecurityFinding(row);
  if (p === null) {
    deleteSecurityFindingsForItems(db, [id]);
    return false;
  }
  inTx(db, () => {
    dbRun(db, UPSERT_SQL, [
      id,
      p.source,
      p.kind,
      p.severity,
      p.rawSeverity,
      p.status,
      p.rawStatus,
      p.packageKey,
      p.packageVersion,
      p.fixedVersion,
      p.repoUrn,
      p.projectRef,
      p.filePath,
      p.line,
      p.rule,
      p.confidence,
      p.exploitSignal,
      p.dedupeKey,
      nowMs,
      nowMs,
      p.status === "resolved" ? nowMs : null,
    ]);
    dbRun(db, "DELETE FROM security_finding_advisory WHERE item_id = ?", [id]);
    for (const adv of p.advisoryIds) {
      dbRun(
        db,
        "INSERT OR IGNORE INTO security_finding_advisory (item_id, advisory_id) VALUES (?, ?)",
        [id, adv],
      );
    }
  });
  return true;
}

export function deleteSecurityFindingsForItems(db: Database, itemIds: readonly string[]): void {
  if (itemIds.length === 0) return;
  inTx(db, () => {
    for (let i = 0; i < itemIds.length; i += CHUNK) {
      const chunk = itemIds.slice(i, i + CHUNK);
      const marks = chunk.map(() => "?").join(",");
      dbRun(db, `DELETE FROM security_finding_advisory WHERE item_id IN (${marks})`, chunk);
      dbRun(db, `DELETE FROM security_finding WHERE item_id IN (${marks})`, chunk);
    }
  });
}

export function deleteSecurityFindingsForService(db: Database, service: string): void {
  inTx(db, () => {
    dbRun(
      db,
      "DELETE FROM security_finding_advisory WHERE item_id IN (SELECT id FROM item WHERE service = ?)",
      [service],
    );
    dbRun(
      db,
      "DELETE FROM security_finding WHERE item_id IN (SELECT id FROM item WHERE service = ?)",
      [service],
    );
  });
}

export function countSecurityFindings(db: Database): number {
  return (db.query("SELECT COUNT(*) AS n FROM security_finding").get() as { n: number }).n;
}
