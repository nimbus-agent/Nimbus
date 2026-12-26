/** A connector's scheduler row and health, as the status a caller reads. */

import type { Database } from "bun:sqlite";
import { getConnectorHealth } from "../../connectors/health.ts";
import type { SchedulerStateRow } from "../scheduler-state-repository.ts";
import { statusLastError } from "../status-last-error.ts";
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

export function syncStatusOf(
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
    // A pause and a rate limit carry their reason in the health row; it wins over a stale sync error.
    lastError: statusLastError(
      status === "paused",
      health.state === "rate_limited",
      row.error_msg,
      health.lastError,
    ),
    consecutiveFailures: row.consecutive_failures,
    healthState: health.state,
    healthRetryAfterMs: health.retryAfter === undefined ? null : health.retryAfter.getTime(),
    depth,
    enabled: status !== "paused",
  };
}
