/** A connector's persisted sync state: its status, scheduler row, depth and cursor. */
import type { Database } from "bun:sqlite";
import { getConnectorHealth, transitionHealth } from "../../connectors/health.ts";
import type { ReindexDepth } from "../../connectors/reindex.ts";
import { dbRun } from "../../db/write.ts";
import {
  clearSchedulerCursor,
  countItemsForService,
  listAllSchedulerStates,
  loadSchedulerState,
  type SchedulerStateRow,
  setPaused,
  upsertSchedulerRegistration,
} from "../../sync/scheduler-store.ts";
import { statusLastError } from "../../sync/status-last-error.ts";
import type { SyncStatus } from "../../sync/types.ts";

function persistedSyncStatus(db: Database, row: SchedulerStateRow): SyncStatus {
  let status: SyncStatus["status"] = "ok";
  if (row.paused === 1) {
    status = "paused";
  } else if (row.status === "error") {
    status = "error";
  } else if (row.status === "backoff") {
    status = "backoff";
  }
  const health = getConnectorHealth(db, row.service_id);
  const depthRow = db
    .query(`SELECT depth FROM sync_state WHERE connector_id = ?`)
    .get(row.service_id) as { depth: string | null } | null | undefined;
  const depth = (depthRow?.depth ?? "full") as ReindexDepth;
  return {
    serviceId: row.service_id,
    status,
    lastSyncAt: row.last_sync_at,
    nextSyncAt: row.next_sync_at,
    intervalMs: row.interval_ms,
    itemCount: countItemsForService(db, row.service_id),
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

export function persistedConnectorStatuses(db: Database, serviceIdFilter?: string): SyncStatus[] {
  if (serviceIdFilter !== undefined && serviceIdFilter !== "") {
    const row = loadSchedulerState(db, serviceIdFilter);
    if (row === null) {
      return [];
    }
    return [persistedSyncStatus(db, row)];
  }
  const rows = listAllSchedulerStates(db);
  return rows.map((r) => persistedSyncStatus(db, r));
}

/**
 * Clear a connector's `unauthenticated` health after its credential was
 * re-verified against the provider.
 *
 * Exists because `db` is private and `connector.auth`'s handler has no other
 * route to it — the same reason `ensureConnectorSchedulerRegistration` lives
 * here. Call ONLY on a probe that actually returned `valid`: clearing on an
 * unverified store would reinstate the over-claim this change removes.
 *
 * Only fires from `unauthenticated`. `nextState` maps `reauthenticated` to
 * `healthy` unconditionally, which would otherwise force `paused` back to
 * dispatching (dispatch actually stays blocked by `scheduler_state.paused`,
 * so `connector status` would report `healthy` for a connector still not
 * syncing) and `rate_limited` back to `healthy` mid-Retry-After-window
 * (`healthGatePreventsDispatchSnapshot` only reads `retryAfter` when
 * `state === "rate_limited"`, so clearing it resumes dispatch immediately).
 * Neither is what re-verifying a credential should do to those states.
 */
export function markConnectorReauthenticated(db: Database, serviceId: string): void {
  if (getConnectorHealth(db, serviceId).state !== "unauthenticated") {
    return;
  }
  transitionHealth(db, serviceId, { type: "reauthenticated" });
}

export function ensureGithubActionsSchedulerCompanion(
  db: Database,
  params: { githubPatPresent: boolean; now: number; intervalMs: number },
): void {
  if (!params.githubPatPresent) {
    return;
  }
  if (loadSchedulerState(db, "github") === null) {
    return;
  }
  if (loadSchedulerState(db, "github_actions") !== null) {
    return;
  }
  upsertSchedulerRegistration(db, "github_actions", params.intervalMs, params.now, false);
}

export function ensureCircleciSchedulerCompanion(
  db: Database,
  params: { circleciTokenPresent: boolean; now: number; intervalMs: number },
): void {
  if (!params.circleciTokenPresent) {
    return;
  }
  if (loadSchedulerState(db, "github") === null) {
    return;
  }
  if (loadSchedulerState(db, "circleci") !== null) {
    return;
  }
  upsertSchedulerRegistration(db, "circleci", params.intervalMs, params.now, false);
}

export function pauseConnectorSync(db: Database, serviceId: string): void {
  if (loadSchedulerState(db, serviceId) === null) {
    throw new Error(`Unknown connector: ${serviceId}`);
  }
  setPaused(db, serviceId, true);
  // The no-scheduler twin of SyncScheduler.pause: without the transition a stale health
  // last_error would outrank the scheduler row's error in the paused status.
  transitionHealth(db, serviceId, { type: "paused" });
}

export function resumeConnectorSync(db: Database, serviceId: string): void {
  if (loadSchedulerState(db, serviceId) === null) {
    throw new Error(`Unknown connector: ${serviceId}`);
  }
  setPaused(db, serviceId, false);
  // Health "paused" is a scheduler skip state; leaving it would block a later scheduler.
  transitionHealth(db, serviceId, { type: "resumed" });
}

export function setConnectorDepth(db: Database, serviceId: string, depth: ReindexDepth): void {
  const rows = dbRun(db, `UPDATE sync_state SET depth = ? WHERE connector_id = ?`, [
    depth,
    serviceId,
  ]);
  if (rows.changes === 0) {
    dbRun(
      db,
      `INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token, depth) VALUES (?, NULL, NULL, ?)`,
      [serviceId, depth],
    );
  }
}

export function getConnectorDepth(db: Database, serviceId: string): ReindexDepth {
  const row = db.query(`SELECT depth FROM sync_state WHERE connector_id = ?`).get(serviceId) as
    | { depth: string }
    | null
    | undefined;
  if (row == null) {
    throw new Error(`unknown connector: ${serviceId}`);
  }
  return row.depth as ReindexDepth;
}

export function clearConnectorSyncCursor(db: Database, serviceId: string): void {
  if (loadSchedulerState(db, serviceId) === null) {
    throw new Error(`Unknown connector: ${serviceId}`);
  }
  clearSchedulerCursor(db, serviceId);
}

/**
 * NOT the live sync-state write path — this method has no production
 * callers (only its own definition and tests reference it); the scheduler
 * records a sync through `sync/scheduler-store.ts`, and the row that
 * materialises `depth` for a never-configured connector is created by
 * `connectors/health/rows.ts` `upsertHealthRow()`. The explicit `depth 'full'`
 * below is kept consistent with those sites so a future caller does not
 * reintroduce V21's stale `DEFAULT 'summary'`.
 */
export function recordSync(db: Database, connectorId: string, token: string): void {
  const now = Date.now();
  dbRun(
    db,
    `INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token, depth)
     VALUES (?, ?, ?, 'full')
     ON CONFLICT(connector_id) DO UPDATE SET
       last_sync_at = excluded.last_sync_at,
       next_sync_token = excluded.next_sync_token`,
    [connectorId, now, token],
  );
}

export function getLastSyncToken(db: Database, connectorId: string): string | null {
  const row = db
    .query("SELECT next_sync_token FROM sync_state WHERE connector_id = ?")
    .get(connectorId) as { next_sync_token: string | null } | null | undefined;
  const t = row?.next_sync_token;
  return t == null || t === "" ? null : t;
}
