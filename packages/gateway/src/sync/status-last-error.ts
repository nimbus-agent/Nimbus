import type { ConnectorHealthState } from "../connectors/health/types.ts";

/**
 * The ONE rule for the `lastError` a connector status reports. A paused service's stated pause
 * reason (kept on the health row) wins over a stale sync error left in the scheduler row, and a
 * rate-limited one reports only why it waits. A refused sign-in is recorded on the health row alone,
 * so it wins too: the scheduler row still holds the error of an earlier, unrelated failure. A pause
 * with no stated reason, and every other service, report the scheduler row's error.
 */
export function statusLastError(
  paused: boolean,
  healthState: ConnectorHealthState,
  schedulerError: string | null,
  healthError: string | undefined,
): string | null {
  if (paused || healthState === "unauthenticated") return healthError ?? schedulerError ?? null;
  if (healthState === "rate_limited") return healthError ?? null;
  return schedulerError ?? null;
}
