// The health columns of `sync_state`: reading, creating and writing a row, and the snapshot a row means.

import type { Database } from "bun:sqlite";
import { dbRun } from "../../db/write.ts";
import type { ConnectorHealthSnapshot, ConnectorHealthState } from "./types.ts";

export interface SyncStateHealthRow {
  health_state: string;
  configured: number;
  retry_after: number | null;
  backoff_until: number | null;
  backoff_attempt: number;
  last_error: string | null;
  last_sync_at: number | null;
}

export function readHealthRow(db: Database, connectorId: string): SyncStateHealthRow | null {
  return (
    (db
      .query(
        `SELECT health_state, configured, retry_after, backoff_until, backoff_attempt, last_error, last_sync_at
         FROM sync_state WHERE connector_id = ?`,
      )
      .get(connectorId) as SyncStateHealthRow | null) ?? null
  );
}

/**
 * Create the `sync_state` row for a connector that has none, and leave an existing one alone.
 * `configured` is explicit because the two callers disagree: a real transition means a credential
 * exists (1, also the V56 default), while `not_configured` on a never-observed connector must land
 * as 0, or the next transition to create the row would insert it configured and report healthy.
 */
export function insertHealthRowIfMissing(
  db: Database,
  connectorId: string,
  configured: 0 | 1,
): void {
  // `depth` is written explicitly, and this is the ONLY `sync_state` insert
  // that runs in production for a connector whose depth was never set: it is
  // reached from `transitionHealth()`, which the scheduler calls on
  // `sync_success`, on pause/resume, and on every error path. Omitting the
  // column lets the row inherit V21's stale `DEFAULT 'summary'` — and since
  // V49 only backfilled rows that already EXISTED, every connector added
  // after the upgrade would index at `full` for exactly one sync (no row yet
  // → `getDepthForService` falls back to `full`) and then permanently at
  // `summary`: 512-char bodies, `body_complete` pinned to 0, and
  // `nimbus index rebody` permanently disarmed for that service.
  // `'full'` matches the V49 backfill, `getDepthForService`'s no-row
  // fallback, and `recordSync`'s insert — one value across every path that
  // materialises a depth nobody chose.
  dbRun(
    db,
    `INSERT OR IGNORE INTO sync_state (connector_id, last_sync_at, next_sync_token, depth, configured)
     VALUES (?, NULL, NULL, 'full', ?)`,
    [connectorId, configured],
  );
}

export function upsertHealthRow(
  db: Database,
  connectorId: string,
  patch: {
    health_state: string;
    retry_after: number | null;
    backoff_until: number | null;
    backoff_attempt: number;
    last_error: string | null;
  },
): void {
  insertHealthRowIfMissing(db, connectorId, 1);
  dbRun(
    db,
    `UPDATE sync_state
     SET health_state   = ?,
         retry_after    = ?,
         backoff_until  = ?,
         backoff_attempt = ?,
         last_error     = ?
     WHERE connector_id = ?`,
    [
      patch.health_state,
      patch.retry_after,
      patch.backoff_until,
      patch.backoff_attempt,
      patch.last_error,
      connectorId,
    ],
  );
}

export function buildSnapshot(
  connectorId: string,
  row: SyncStateHealthRow | null,
): ConnectorHealthSnapshot {
  if (row === null) {
    // No row means this connector has never been observed at all. Reporting `healthy` here was
    // an assertion nothing supported, and it is the half of F6 that needs no scheduler run to
    // reproduce — a fresh install claimed ~90 healthy connectors. `not_configured` is the
    // honest reading, and it is self-correcting: the first successful sync overwrites it, so a
    // connector configured moments ago reads this only until its next tick.
    return { connectorId, state: "not_configured", backoffAttempt: 0 };
  }
  const snap: ConnectorHealthSnapshot = {
    connectorId,
    // `configured = 0` outranks whatever the last attempt recorded. A connector with no
    // credential cannot be healthy in any sense a reader cares about, and the stored
    // `health_state` at that point describes an attempt that is no longer repeatable.
    state:
      row.configured === 0
        ? "not_configured"
        : ((row.health_state as ConnectorHealthState) ?? "healthy"),
    backoffAttempt: row.backoff_attempt ?? 0,
  };
  if (row.retry_after !== null) {
    snap.retryAfter = new Date(row.retry_after);
  }
  if (row.backoff_until !== null) {
    snap.backoffUntil = new Date(row.backoff_until);
  }
  if (row.last_error !== null) {
    snap.lastError = row.last_error;
  }
  if (row.last_sync_at !== null) {
    snap.lastSuccessfulSync = new Date(row.last_sync_at);
  }
  return snap;
}
