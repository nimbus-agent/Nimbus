/** After a credential was stored: make the services that were waiting for it run again. */

import type { Database } from "bun:sqlite";
import { transitionHealth } from "../connectors/health.ts";
import {
  loadSchedulerState,
  type SchedulerStateRow,
  updateSchedulerState,
} from "./scheduler-store.ts";

/** The stored health columns. `getConnectorHealth` answers `not_configured` over them. */
type StoredHealth = { health_state: string; configured: number; retry_after: number | null };

function storedHealth(db: Database, serviceId: string): StoredHealth | null {
  return db
    .query<StoredHealth, [string]>(
      "SELECT health_state, configured, retry_after FROM sync_state WHERE connector_id = ?",
    )
    .get(serviceId);
}

/** Stopped, waiting or skipped. */
function isHeldBack(row: SchedulerStateRow, health: StoredHealth | null): boolean {
  if (row.status !== "ok") return true;
  return health?.health_state === "unauthenticated" || health?.configured === 0;
}

/** Now, or the end of a rate limit that is still in force: a new credential does not end it. */
function dueAt(health: StoredHealth | null, now: number): number {
  if (health?.health_state !== "rate_limited") return now;
  return Math.max(now, health.retry_after ?? now);
}

function restartOne(db: Database, serviceId: string, now: number): boolean {
  const row = loadSchedulerState(db, serviceId);
  if (row === null || row.paused === 1) return false;
  const health = storedHealth(db, serviceId);
  if (!isHeldBack(row, health)) return false;
  updateSchedulerState(db, {
    serviceId,
    cursor: row.cursor,
    intervalMs: row.interval_ms,
    lastSyncAt: row.last_sync_at,
    nextSyncAt: dueAt(health, now),
    status: "ok",
    errorMsg: null,
    consecutiveFailures: 0,
    paused: false,
  });
  // The one state here that blocks a run. `error` and `degraded` stay: only a good run says healthy.
  if (health?.health_state === "unauthenticated") {
    transitionHealth(db, serviceId, { type: "reauthenticated" });
  }
  return true;
}

/** Restarts those of `serviceIds` that were stopped, waiting or skipped, and returns them. */
export function restartAfterSignIn(
  db: Database,
  serviceIds: readonly string[],
  now: number,
): string[] {
  return serviceIds.filter((id) => restartOne(db, id, now));
}
