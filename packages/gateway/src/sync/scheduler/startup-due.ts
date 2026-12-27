/** When a sync that came due while the gateway was not running gets its turn. */

import type { SchedulerStateRepository } from "../scheduler-state-repository.ts";

const STARTUP_NEXT_SYNC_SLACK_MS = 250;

/**
 * The longest an overdue sync waits after a start. Short enough that a daily sync still runs on a
 * computer that is restarted every day; long enough to keep the start itself quiet.
 */
export const STARTUP_OVERDUE_MAX_WAIT_MS = 5 * 60 * 1000;

/** Gives every overdue sync of `serviceIds` its new time. */
export function spreadOverdueSyncs(
  sched: SchedulerStateRepository,
  serviceIds: Iterable<string>,
  now: number,
): void {
  for (const id of serviceIds) {
    const row = sched.loadState(id);
    if (row?.next_sync_at == null) continue;
    const nextAt = overdueSyncTime(now, row.next_sync_at, row.interval_ms);
    if (nextAt !== null) sched.writeNextSyncAt(id, nextAt);
  }
}

/** The new time for a sync due at `dueAt`, or null when it is not overdue and keeps its time. */
export function overdueSyncTime(now: number, dueAt: number, intervalMs: number): number | null {
  if (dueAt >= now) return null;
  if (now - dueAt <= STARTUP_NEXT_SYNC_SLACK_MS) return now;
  return now + Math.min(intervalMs, STARTUP_OVERDUE_MAX_WAIT_MS);
}
