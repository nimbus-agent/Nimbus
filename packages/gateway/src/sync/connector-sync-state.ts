import type { Database } from "bun:sqlite";

import { transitionHealth } from "../connectors/health.ts";
import { dbRun } from "../db/write.ts";
import { isConnectorConfigured } from "./connector-configured.ts";
import type { SyncRuntimeContext } from "./types.ts";

/**
 * `sync_state.last_sync_at` is the column every freshness reader (`nimbus index health`, the
 * briefing, the incident and on-call assemblers, the status page, free/busy) reads, but the
 * scheduler's own success record lives in `scheduler_state.last_sync_at`. Nothing in production
 * wrote the first, so on a real install every connector read "never synced". This module is the
 * single writer, plus the two boot-time repairs an upgraded database needs.
 */

/**
 * Record a run the scheduler finished without an error. A CONFIGURED connector's successful sync
 * is stamped. An unconfigured connector's run is skipped and synced nothing: its stamp is cleared
 * (`runJob` records the `not_configured` flag BEFORE this runs), so it never reads as fresh. After
 * a real sync, call it AFTER the `sync_success` health transition: on a connector's first run that
 * creates the row.
 */
export function recordSuccessfulRun(db: Database, connectorId: string, at: number): void {
  dbRun(
    db,
    `UPDATE sync_state SET last_sync_at = CASE WHEN configured != 0 THEN ? ELSE NULL END
     WHERE connector_id = ?`,
    [at, connectorId],
  );
}

/**
 * Idempotent boot backfill: a configured row with no `last_sync_at` takes the scheduler's last
 * success time. Rows that already carry one are never overwritten. Returns the rows repaired.
 */
export function backfillSyncStateLastSyncAt(db: Database): number {
  return dbRun(
    db,
    `UPDATE sync_state
     SET last_sync_at = (SELECT s.last_sync_at FROM scheduler_state s WHERE s.service_id = sync_state.connector_id)
     WHERE configured != 0
       AND last_sync_at IS NULL
       AND (SELECT s.last_sync_at FROM scheduler_state s WHERE s.service_id = sync_state.connector_id) IS NOT NULL`,
  ).changes;
}

/**
 * Upgrade repair: a connector that was never configured, but which a v7-era scheduler failed
 * five times, sits at `scheduler_state.status = 'error'` with no `next_sync_at`. The scheduler
 * never dispatches such a row, so it never reaches the configured probe that would reclassify it,
 * and it reads `error` forever. Each error row is probed; one with no credential becomes
 * `not_configured` with the scheduler state reset and no sync time. A configured one (an expired credential, a
 * genuine failure) is left exactly as it is: this never retries a connector. Returns the ids
 * reclassified.
 */
export async function reconcileStickyConnectorErrors(
  db: Database,
  serviceIds: Iterable<string>,
  isConfigured: (serviceId: string) => Promise<boolean>,
  now: number = Date.now(),
): Promise<string[]> {
  const reclassified: string[] = [];
  for (const id of serviceIds) {
    const row = db
      .query("SELECT status, interval_ms FROM scheduler_state WHERE service_id = ?")
      .get(id) as { status: string; interval_ms: number } | null;
    if (row?.status !== "error") continue;
    if (await isConfigured(id)) continue; // NOSONAR S9382: one isConfigured check at a time; each may read the Vault
    transitionHealth(db, id, { type: "not_configured" });
    // The stored health describes an attempt nobody can repeat; clear it so a later credential
    // starts from a clean row rather than resurrecting the old error. The sync time goes too, in
    // both tables, as a skipped unconfigured run clears it: the error path keeps the time of an
    // earlier success (or of an older version's skip), and `connector list` would show it as the
    // last sync of a connector that has no credential until the scheduler's next look.
    dbRun(
      db,
      `UPDATE sync_state SET health_state = 'healthy', last_error = NULL, retry_after = NULL,
              backoff_until = NULL, backoff_attempt = 0, last_sync_at = NULL WHERE connector_id = ?`,
      [id],
    );
    dbRun(
      db,
      `UPDATE scheduler_state SET status = 'ok', consecutive_failures = 0, error_msg = NULL,
              last_sync_at = NULL, next_sync_at = ? WHERE service_id = ?`,
      [now + row.interval_ms, id],
    );
    reclassified.push(id);
  }
  return reclassified;
}

/**
 * Scheduler-start entry point. Order matters: reclassify first, so the backfill never copies a
 * no-op's time. It repairs stored state only: a failure here is logged nowhere and never blocks
 * or fails `start`.
 */
export async function reconcileConnectorSyncState(
  db: Database,
  serviceIds: Iterable<string>,
  ctx: Pick<SyncRuntimeContext, "vault" | "extensionCredentialsFor" | "credentialFor">,
): Promise<void> {
  const configured = (id: string): Promise<boolean> =>
    isConnectorConfigured(ctx.vault, id, ctx.extensionCredentialsFor, ctx.credentialFor);
  try {
    await reconcileStickyConnectorErrors(db, [...serviceIds], configured);
    backfillSyncStateLastSyncAt(db);
  } catch {
    // Best effort by design; the next boot repeats it (both steps are idempotent).
  }
}
