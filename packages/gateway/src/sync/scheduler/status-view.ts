/** A connector's scheduler row and health, as the status a caller reads. */

import type { Database } from "bun:sqlite";
import { getConnectorHealth } from "../../connectors/health.ts";
import type { SchedulerStateRepository, SchedulerStateRow } from "../scheduler-state-repository.ts";
import { statusLastError } from "../status-last-error.ts";
import { stoppedEarlyOf } from "../stopped-early.ts";
import type { SyncStatus } from "../types.ts";

export function connectorDepth(
  db: Database,
  serviceId: string,
): "metadata_only" | "summary" | "full" {
  const row = db.query(`SELECT depth FROM sync_state WHERE connector_id = ?`).get(serviceId) as
    | { depth: string | null }
    | null
    | undefined;
  if (row == null) {
    return "full";
  }
  return (row.depth ?? "full") as "metadata_only" | "summary" | "full";
}

function syncStatusOf(
  db: Database,
  serviceId: string,
  row: SchedulerStateRow,
  run: { itemCount: number; syncing: boolean },
): SyncStatus {
  let status: SyncStatus["status"] = "ok";
  if (row.paused === 1) {
    status = "paused";
  } else if (run.syncing) {
    status = "syncing";
  } else if (row.status === "error") {
    status = "error";
  } else if (row.status === "backoff") {
    status = "backoff";
  }
  const health = getConnectorHealth(db, serviceId);
  const depth = connectorDepth(db, serviceId);
  return {
    serviceId,
    status,
    lastSyncAt: row.last_sync_at,
    nextSyncAt: row.next_sync_at,
    intervalMs: row.interval_ms,
    itemCount: run.itemCount,
    // A pause, a rate limit and a refused sign-in carry their reason in the health row; it wins over a stale sync error.
    lastError: statusLastError(status === "paused", health.state, row.error_msg, health.lastError),
    consecutiveFailures: row.consecutive_failures,
    healthState: health.state,
    healthRetryAfterMs: health.retryAfter === undefined ? null : health.retryAfter.getTime(),
    depth,
    enabled: status !== "paused",
    ...stoppedEarlyOf(db, serviceId),
  };
}

/** The status of each of `serviceIds` that has a scheduler row. */
export function syncStatuses(
  db: Database,
  sched: SchedulerStateRepository,
  serviceIds: readonly string[],
  inFlight: ReadonlySet<string>,
): SyncStatus[] {
  const out: SyncStatus[] = [];
  for (const id of serviceIds) {
    const row = sched.loadState(id);
    if (row === null) continue;
    const itemCount = sched.countItemsForService(id);
    out.push(syncStatusOf(db, id, row, { itemCount, syncing: inFlight.has(id) }));
  }
  return out;
}
