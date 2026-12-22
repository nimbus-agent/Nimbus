/**
 * A stale mark set at runtime (a failed fingerprint refresh while indexing, or a failed own-address
 * refresh) starts the same single-flight background rebuild the boot runs, instead of leaving every agent
 * masked as out of date until the next boot (I67). A leaf: boot registers the starter
 * (`setGuardStaleRepair`), and `markGuardStaleAndRepair` in `fingerprints.ts` requests it.
 *
 * A failing rebuild marks the guard stale through `markGuardStale` alone, never through this, so a repair
 * never starts another; and repairs start at most once per `GUARD_STALE_REPAIR_MIN_INTERVAL_MS`, so an index
 * that keeps failing one item is not rewalked on every sync.
 */

/** The least time between two repair starts. */
export const GUARD_STALE_REPAIR_MIN_INTERVAL_MS = 300_000;

let starter: (() => void) | undefined;
let lastStart = Number.NEGATIVE_INFINITY;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Registers the starter (boot), or removes it (shutdown, tests). Either resets the interval. */
export function setGuardStaleRepair(start: (() => void) | undefined): void {
  starter = start;
  lastStart = Number.NEGATIVE_INFINITY;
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
    lastStart = Date.now();
    starter?.();
  }, wait);
  timer.unref();
}
