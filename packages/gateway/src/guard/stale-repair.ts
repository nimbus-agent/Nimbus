/**
 * A stale mark set at runtime (a failed fingerprint refresh while indexing, or a failed own-address
 * refresh) starts the same single-flight background rebuild the boot runs, instead of leaving every agent
 * masked as out of date until the next boot (I67). A leaf: boot registers the starter
 * (`setGuardStaleRepair`), and `markGuardStaleAndRepair` in `fingerprints.ts` requests it.
 *
 * A failing rebuild marks the guard stale through `markGuardStale` alone, never through this, so a repair
 * never starts another; and repairs start at most once per `GUARD_STALE_REPAIR_MIN_INTERVAL_MS`, so an index
 * that keeps failing one item is not rewalked on every sync. A request made while another rebuild holds the
 * single-flight flag (boot's background run, `guard.rebuild`) is not dropped: that rebuild clears `stale`
 * only when it starts, so the request waits and is made again when the flag is released
 * (`noteGuardRebuildReleased`, called by `endGuardRebuild`).
 */

/** The least time between two repair starts. */
export const GUARD_STALE_REPAIR_MIN_INTERVAL_MS = 300_000;

/** Starts one repair; false when another rebuild holds the single-flight flag and nothing started. */
export type GuardStaleRepairStarter = () => boolean;

let starter: GuardStaleRepairStarter | undefined;
let lastStart = Number.NEGATIVE_INFINITY;
let timer: ReturnType<typeof setTimeout> | undefined;
/** A request found the flag held: made again when it is released. */
let waitingForRelease = false;

/** Registers the starter (boot), or removes it (shutdown, tests). Either resets the interval. */
export function setGuardStaleRepair(start: GuardStaleRepairStarter | undefined): void {
  starter = start;
  lastStart = Number.NEGATIVE_INFINITY;
  waitingForRelease = false;
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
}

/**
 * Asks for one background repair: started on a later tick (never inside the item write that failed), at
 * once unless one started within the interval, and only one request waits at a time. Does nothing before
 * boot registers the starter.
 */
export function requestGuardStaleRepair(): void {
  if (starter === undefined || timer !== undefined) return;
  const wait = Math.max(0, lastStart + GUARD_STALE_REPAIR_MIN_INTERVAL_MS - Date.now());
  timer = setTimeout(() => {
    timer = undefined;
    if (starter === undefined) return;
    // Only a start that happened counts against the interval.
    if (starter()) lastStart = Date.now();
    else waitingForRelease = true;
  }, wait);
  timer.unref();
}

/** The single-flight rebuild flag was released: a request that found it held is made again. */
export function noteGuardRebuildReleased(): void {
  if (!waitingForRelease) return;
  waitingForRelease = false;
  requestGuardStaleRepair();
}
