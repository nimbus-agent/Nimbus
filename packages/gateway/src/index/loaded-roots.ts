/**
 * The `[[filesystem.roots]]` folders a sync scheduler was built with. The scheduler reads them once, at
 * start, so a folder added to nimbus.toml later is not here until the gateway restarts; reading the
 * file again could not tell the two apart. Kept beside the scheduler, never module-wide.
 */
import { existsSync } from "node:fs";

import type { SyncScheduler } from "../sync/scheduler.ts";
import { rootPathKey } from "./registered-roots-store.ts";

const loaded = new WeakMap<SyncScheduler, ReadonlySet<string>>();

/** Records the configured folders at start. A folder that was missing then is not synced, so not kept. */
export function recordLoadedRoots(
  scheduler: SyncScheduler,
  roots: readonly { readonly path: string }[],
): void {
  loaded.set(
    scheduler,
    new Set(roots.filter((r) => existsSync(r.path)).map((r) => rootPathKey(r.path))),
  );
}

export function isRootLoaded(scheduler: SyncScheduler | undefined, path: string): boolean {
  if (scheduler === undefined) return false;
  return loaded.get(scheduler)?.has(rootPathKey(path)) ?? false;
}
