/** What `connector sync` and `connector list` say about a sync that runs or waits for its turn. */

/** `progress` of a status row; the gateway's `sync/run-progress.ts` describes each field. */
export interface SyncProgress {
  readonly phase: "queued" | "working" | "waiting";
  readonly startedAt?: number;
  readonly itemsSaved?: number;
  readonly lastActivityAt?: number;
  readonly waitingUntil?: number;
  readonly queuedBehind?: number;
}

/** After this long without a sign of life a sync may be stuck. */
const QUIET_MS = 120_000;

export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${String(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${String(m)}m ${String(s % 60)}s`;
  return `${String(Math.floor(m / 60))}h ${String(m % 60)}m`;
}

export function itemCount(n: number): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? "item" : "items"}`;
}

function queuedText(behind: number): string {
  if (behind === 0) return "queued, starts next";
  return `queued behind ${String(behind)} other ${behind === 1 ? "sync" : "syncs"}`;
}

export function isQuiet(p: SyncProgress, now: number): boolean {
  return p.phase === "working" && now - (p.lastActivityAt ?? now) >= QUIET_MS;
}

function lifeText(p: SyncProgress, now: number): string {
  if (p.phase === "waiting") {
    return `request limit of the service, goes on in ${elapsed((p.waitingUntil ?? now) - now)}`;
  }
  const quiet = elapsed(now - (p.lastActivityAt ?? now));
  return isQuiet(p, now)
    ? `no sign of life for ${quiet}: it may be stuck`
    : `last activity ${quiet} ago`;
}

/** One line, without the service's name. */
export function progressText(p: SyncProgress, now: number): string {
  if (p.phase === "queued") return queuedText(p.queuedBehind ?? 0);
  const time = elapsed(now - (p.startedAt ?? now));
  return [p.phase, time, itemCount(p.itemsSaved ?? 0), lifeText(p, now)].join("   ");
}
