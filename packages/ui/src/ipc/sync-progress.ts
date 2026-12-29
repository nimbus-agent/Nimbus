/** The `progress` of a `connector.listStatus` row: numbers about a sync that runs or waits its turn. */

import { isRecord } from "./client/replies";

export interface RunningSync {
  readonly service: string;
  readonly text: string;
  /** No sign of life for a while: it may be stuck. */
  readonly quiet: boolean;
}

/** As long as the terminal's `nimbus connector sync` waits before it says so. */
const QUIET_MS = 120_000;

const numberOr = (v: unknown, fallback: number): number => (typeof v === "number" ? v : fallback);

function span(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes === 0) return `${seconds}s`;
  return minutes < 60
    ? `${minutes}m ${seconds % 60}s`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function describe(
  progress: Record<string, unknown>,
  now: number,
): { text: string; quiet: boolean } | null {
  const behind = numberOr(progress["queuedBehind"], 0);
  if (progress["phase"] === "queued") {
    const others = `queued behind ${behind} other ${behind === 1 ? "sync" : "syncs"}`;
    return { text: behind === 0 ? "queued, starts next" : others, quiet: false };
  }
  const items = numberOr(progress["itemsSaved"], 0);
  const sofar = `${items.toLocaleString("en-US")} ${items === 1 ? "item" : "items"} in ${span(
    now - numberOr(progress["startedAt"], now),
  )}`;
  if (progress["phase"] === "waiting") {
    const left = span(numberOr(progress["waitingUntil"], now) - now);
    return { text: `${sofar}; request limit of the service, goes on in ${left}`, quiet: false };
  }
  if (progress["phase"] !== "working") return null;
  const silent = now - numberOr(progress["lastActivityAt"], now);
  return silent >= QUIET_MS
    ? { text: `${sofar}; no sign of life for ${span(silent)}, it may be stuck`, quiet: true }
    : { text: `${sofar}; last activity ${span(silent)} ago`, quiet: false };
}

/** The syncs of a raw `connector.listStatus` answer that run or wait; none for an older gateway. */
export function runningSyncs(raw: unknown, now: number): RunningSync[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((row: unknown) => {
    if (!isRecord(row) || typeof row["serviceId"] !== "string" || !isRecord(row["progress"]))
      return [];
    // A connector nobody set up is only looked at, not synced.
    if (row["healthState"] === "not_configured") return [];
    const described = describe(row["progress"], now);
    return described === null ? [] : [{ service: row["serviceId"], ...described }];
  });
}
