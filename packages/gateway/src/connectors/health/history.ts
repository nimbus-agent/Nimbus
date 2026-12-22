// The `connector_health_history` log: one row per recorded transition, read newest first.

import type { Database } from "bun:sqlite";
import { dbRun } from "../../db/write.ts";

export function appendHistory(
  db: Database,
  connectorId: string,
  fromState: string | null,
  toState: string,
  reason: string | null,
  occurredAt: number,
): void {
  dbRun(
    db,
    `INSERT INTO connector_health_history
       (connector_id, from_state, to_state, reason, occurred_at)
     VALUES (?, ?, ?, ?, ?)`,
    [connectorId, fromState, toState, reason, occurredAt],
  );
}

export interface HealthHistoryRow {
  id: number;
  connectorId: string;
  fromState: string | null;
  toState: string;
  reason: string | null;
  occurredAt: Date;
}

export function getConnectorHealthHistory(
  db: Database,
  connectorId: string,
  limit = 100,
): HealthHistoryRow[] {
  const rows = db
    .query(
      `SELECT id, connector_id, from_state, to_state, reason, occurred_at
       FROM connector_health_history
       WHERE connector_id = ?
       ORDER BY occurred_at DESC, id DESC
       LIMIT ?`,
    )
    .all(connectorId, limit) as Array<{
    id: number;
    connector_id: string;
    from_state: string | null;
    to_state: string;
    reason: string | null;
    occurred_at: number;
  }>;

  return rows.map((r) => ({
    id: r.id,
    connectorId: r.connector_id,
    fromState: r.from_state,
    toState: r.to_state,
    reason: r.reason,
    occurredAt: new Date(r.occurred_at),
  }));
}

export function pruneConnectorHealthHistory(db: Database, maxAgeDays: number): number {
  const cutoffMs = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  const result = dbRun(db, `DELETE FROM connector_health_history WHERE occurred_at < ?`, [
    cutoffMs,
  ]);
  return result.changes;
}
