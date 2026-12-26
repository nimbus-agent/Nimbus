import type { Database } from "bun:sqlite";
import { dbRun, dbTransaction } from "../db/write.ts";
import { announceTransition } from "./health/announce.ts";
import { transitionConfiguredFlag } from "./health/configured.ts";
import { appendHistory } from "./health/history.ts";
import { healthPatchFor } from "./health/patch.ts";
import {
  buildSnapshot,
  readHealthRow,
  type SyncStateHealthRow,
  upsertHealthRow,
} from "./health/rows.ts";
import type { ConnectorHealthSnapshot, HealthEvent } from "./health/types.ts";

export {
  getConnectorHealthHistory,
  type HealthHistoryRow,
  pruneConnectorHealthHistory,
} from "./health/history.ts";
export type { ConnectorHealthSnapshot, ConnectorHealthState, HealthEvent } from "./health/types.ts";

export const DEFAULT_MAX_BACKOFF_ATTEMPTS = 10;

export function transitionHealth(
  db: Database,
  connectorId: string,
  event: HealthEvent,
  maxAttempts = DEFAULT_MAX_BACKOFF_ATTEMPTS,
): ConnectorHealthSnapshot {
  const now = Date.now();
  const current = readHealthRow(db, connectorId);
  const fromState = current?.health_state ?? null;

  if (event.type === "skipped_offline") {
    appendHistory(db, connectorId, fromState, fromState ?? "healthy", "skipped (offline)", now);
    return buildSnapshot(connectorId, current);
  }

  if (event.type === "not_configured" || event.type === "configured") {
    return transitionConfiguredFlag(db, connectorId, event, current, fromState, now);
  }

  const patch = healthPatchFor(event, current, now, maxAttempts);
  const detail = event.type === "unauthenticated" ? event.credentialUnreadable : undefined;

  dbTransaction(db, () => {
    upsertHealthRow(db, connectorId, {
      health_state: patch.state,
      retry_after: patch.retryAfterMs,
      backoff_until: patch.backoffUntilMs,
      backoff_attempt: patch.backoffAttempt,
      last_error: patch.lastError,
    });
    appendHistory(db, connectorId, fromState, patch.state, patch.reason, now);
    // Vault recovery (M4) only, branded: a `configured = 0` row would else read `not_configured`.
    if (detail !== undefined) {
      dbRun(db, "UPDATE sync_state SET configured = 1 WHERE connector_id = ?", [connectorId]);
    }
  });

  // AFTER the transaction, deliberately. Emitting from inside `appendHistory` would publish before
  // commit — a rollback would leave clients told of a transition that never happened — and would
  // let a throwing subscriber roll the transaction back. `appendHistory` stays the single place
  // every transition is RECORDED; `announceTransition` is where one of these is ANNOUNCED.
  announceTransition({
    connectorId,
    fromState,
    toState: patch.state,
    reason: patch.reason,
    detail,
    occurredAt: now,
  });

  const updated = readHealthRow(db, connectorId);
  return buildSnapshot(connectorId, updated);
}

export function getConnectorHealth(db: Database, connectorId: string): ConnectorHealthSnapshot {
  const row = readHealthRow(db, connectorId);
  return buildSnapshot(connectorId, row);
}

export function getAllConnectorHealth(db: Database): ConnectorHealthSnapshot[] {
  const rows = db
    .query(
      `SELECT connector_id, health_state, configured, retry_after, backoff_until,
              backoff_attempt, last_error, last_sync_at
       FROM sync_state`,
    )
    .all() as Array<SyncStateHealthRow & { connector_id: string }>;

  return rows.map((r) =>
    buildSnapshot(r.connector_id, {
      health_state: r.health_state,
      configured: r.configured,
      retry_after: r.retry_after,
      backoff_until: r.backoff_until,
      backoff_attempt: r.backoff_attempt,
      last_error: r.last_error,
      last_sync_at: r.last_sync_at,
    }),
  );
}

/**
 * Deletes a removed service's `sync_state` row — the health row `transitionHealth` inserts — the
 * same single row `LocalIndex.removeConnectorIndexData` deletes when a connector or user MCP server
 * is removed. Used when an approved extension is REMOVED, so its `ext_` id stops appearing in
 * `connector.listStatus` / `nimbus connector list`. History rows are kept, as they are there.
 */
export function deleteConnectorHealthRow(db: Database, connectorId: string): void {
  dbRun(db, "DELETE FROM sync_state WHERE connector_id = ?", [connectorId]);
}
