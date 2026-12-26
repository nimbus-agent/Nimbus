/**
 * The ONE rule for the `lastError` a connector status reports. A paused service's stated pause
 * reason (kept on the health row) wins over a stale sync error left in the scheduler row, and a
 * rate-limited one reports only why it waits; a pause with no stated reason, and every other
 * service, report the scheduler row's error.
 */
export function statusLastError(
  paused: boolean,
  rateLimited: boolean,
  schedulerError: string | null,
  healthError: string | undefined,
): string | null {
  if (paused) return healthError ?? schedulerError ?? null;
  if (rateLimited) return healthError ?? null;
  return schedulerError ?? null;
}
