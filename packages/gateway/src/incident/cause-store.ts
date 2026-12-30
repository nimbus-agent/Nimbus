import type { Database } from "bun:sqlite";

import { dbRun } from "../db/write.ts";

/**
 * The ONLY writer of `incident_cause` (V130, static D46(d)): what the owner said was the cause of an incident.
 * One mark per record; it names the record version the owner was looking at.
 */

type MarkedAt = {
  readonly recordVersion: number;
  readonly decidedAtMs: number;
};

/** One of the listed deployments, or none of them. */
export type CauseMark =
  | (MarkedAt & { readonly verdict: "deployment"; readonly deploymentId: string })
  | (MarkedAt & { readonly verdict: "none" });

type Row = {
  readonly record_version: number;
  readonly deployment_id: string | null;
  readonly decided_at_ms: number;
};

export function causeOf(db: Database, recordId: string): CauseMark | null {
  const row = db
    .query(
      "SELECT record_version, deployment_id, decided_at_ms FROM incident_cause WHERE record_id = ?",
    )
    .get(recordId) as Row | null;
  if (row === null) return null;
  const at = { recordVersion: row.record_version, decidedAtMs: row.decided_at_ms };
  // The table's CHECK ties the id to the verdict.
  return row.deployment_id === null
    ? { verdict: "none", ...at }
    : { verdict: "deployment", deploymentId: row.deployment_id, ...at };
}

/** Replaces an earlier mark. */
export function setCause(db: Database, recordId: string, mark: CauseMark): void {
  dbRun(
    db,
    `INSERT INTO incident_cause (record_id, record_version, verdict, deployment_id, decided_at_ms)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (record_id) DO UPDATE SET
       record_version = excluded.record_version, verdict = excluded.verdict,
       deployment_id = excluded.deployment_id, decided_at_ms = excluded.decided_at_ms`,
    [
      recordId,
      mark.recordVersion,
      mark.verdict,
      mark.verdict === "deployment" ? mark.deploymentId : null,
      mark.decidedAtMs,
    ],
  );
}

/** False when there was no mark. */
export function clearCause(db: Database, recordId: string): boolean {
  return dbRun(db, "DELETE FROM incident_cause WHERE record_id = ?", [recordId]).changes > 0;
}

/** Before their records go: no mark remains even with foreign keys off. */
export function deleteCausesOfRecords(db: Database, recordIds: readonly string[]): void {
  dbRun(db, "DELETE FROM incident_cause WHERE record_id IN (SELECT value FROM json_each(?))", [
    JSON.stringify(recordIds),
  ]);
}

/** Marks that name an item of this service, also on a record that does not cite it. Before the items go. */
export function deleteCausesNamingService(db: Database, service: string): void {
  dbRun(
    db,
    "DELETE FROM incident_cause WHERE deployment_id IN (SELECT id FROM item WHERE service = ?)",
    [service],
  );
}
