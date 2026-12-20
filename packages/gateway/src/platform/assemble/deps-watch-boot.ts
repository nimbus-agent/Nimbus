// The deps-watch refresher (Phase 12 slice 8, W8), built for the scheduler mesh. Split out of `scheduler-mesh.ts` so
// that file stays under the 500-line cap.

import type { Database } from "bun:sqlite";
import type { Logger } from "pino";

import { loadDepsProjectRepos } from "../../agents/_lib/deps-queries.ts";
import { type DepsWatchPassCounts, runDepsWatchPass } from "../../agents/_lib/deps-watch.ts";
import {
  createDepsWatchRefresher,
  type DepsWatchRefresher,
} from "../../agents/_lib/deps-watch-refresher.ts";
import { loadNimbusDepsFromConfigDir } from "../../config/deps-toml.ts";
import type { PlatformPaths } from "../paths.ts";

/** One pass with `[deps] watch_threshold` and `[security.project_repos]` read now, from the config dir. */
export function runDepsWatchFromConfig(
  db: Database,
  configDir: string,
  signal: AbortSignal,
  nowMs: number = Date.now(),
): Promise<DepsWatchPassCounts> {
  return runDepsWatchPass(db, {
    threshold: loadNimbusDepsFromConfigDir(configDir).watchThreshold,
    projectRepos: loadDepsProjectRepos(configDir),
    nowMs,
    signal,
  });
}

/**
 * `[deps] watch_threshold` and `[security.project_repos]` are re-read on every pass, so an edited nimbus.toml applies
 * to the next GitHub sync without a restart. Built on a demo gateway too (like the other refreshers), but its
 * `onSync` never arms a pass there (I41).
 */
export function createSchedulerDepsWatchRefresher(
  paths: Pick<PlatformPaths, "configDir" | "demo">,
  db: Database,
  syncLogger: Pick<Logger, "warn">,
  /** Tests only: a shorter debounce. */
  debounceMs?: number,
): DepsWatchRefresher {
  return createDepsWatchRefresher({
    demo: Boolean(paths.demo),
    ...(debounceMs === undefined ? {} : { debounceMs }),
    runPass: (signal) => runDepsWatchFromConfig(db, paths.configDir, signal),
    onError: (err) => {
      syncLogger.warn({ err }, "deps-watch pass failed");
    },
  });
}
