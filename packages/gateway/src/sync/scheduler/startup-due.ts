/** When a sync that came due while the gateway was not running gets its turn. */

const STARTUP_NEXT_SYNC_SLACK_MS = 250;

/**
 * The longest an overdue sync waits after a start. Short enough that a daily sync still runs on a
 * computer that is restarted every day; long enough to keep the start itself quiet.
 */
export const STARTUP_OVERDUE_MAX_WAIT_MS = 5 * 60 * 1000;

/** The new time for a sync due at `dueAt`, or null when it is not overdue and keeps its time. */
export function overdueSyncTime(now: number, dueAt: number, intervalMs: number): number | null {
  if (dueAt >= now) return null;
  if (now - dueAt <= STARTUP_NEXT_SYNC_SLACK_MS) return now;
  return now + Math.min(intervalMs, STARTUP_OVERDUE_MAX_WAIT_MS);
}
