// Phase 8 S1a: runs the declared-service projection at boot and after each connector sync.
//
// `loadConfigs` is the RAW loader, which THROWS on a malformed `[metrics.dora.*]`/`[ci.service.*]`
// block. A throw reaches `onError` and the pass makes NO projection call. The degrade-to-empty
// loader (`loadServiceConfigsOrDegrade`) must never feed this: an empty list here means "every
// service was removed", and a config typo would delete every `service` item.
//
// Not registered for shutdown: the debounce timer is `unref`'d (`util/pass-scheduler.ts`), so it
// never holds the process open, and the projection is one synchronous transaction, so it cannot be
// interrupted midway. A debounce that fires after the DB has closed throws into `onError`.

import type { Database } from "bun:sqlite";
import type { Logger } from "pino";

import { loadNimbusServiceConfigsFromConfigDir } from "../config/nimbus-toml.ts";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import { createPassScheduler } from "../util/pass-scheduler.ts";
import { type ProjectionSummary, projectDeclaredServices } from "./declared-projection.ts";

export const CATALOG_DEBOUNCE_MS = 5_000;

export interface CatalogRefresherDeps {
  readonly debounceMs: number;
  readonly loadConfigs: () => readonly ServiceConfig[];
  readonly project: (configs: readonly ServiceConfig[]) => ProjectionSummary;
  readonly onError?: (err: unknown) => void;
}

export interface CatalogRefresher {
  trigger(): void;
  stop(): void;
}

export function createCatalogRefresher(deps: CatalogRefresherDeps): CatalogRefresher {
  const scheduler = createPassScheduler<ProjectionSummary, undefined>({
    debounceMs: deps.debounceMs,
    // Load first: a throw rejects the pass before `project` is reached.
    runPass: () => Promise.try(() => deps.project(deps.loadConfigs())),
    scheduledOptions: undefined,
    ...(deps.onError === undefined ? {} : { onError: deps.onError }),
    refuse: (kind) => new Error(`service catalog projection refused: ${kind}`),
  });
  return { trigger: scheduler.trigger, stop: scheduler.stop };
}

/** The production wiring, used by `platform/assemble/scheduler-mesh.ts`. Starts the boot pass. */
export function createSchedulerCatalogRefresher(
  configDir: string,
  db: Database,
  logger: Logger,
  debounceMs: number = CATALOG_DEBOUNCE_MS,
): CatalogRefresher {
  const refresher = createCatalogRefresher({
    debounceMs,
    loadConfigs: () => [...loadNimbusServiceConfigsFromConfigDir(configDir).values()],
    project: (configs) => projectDeclaredServices(db, configs, Date.now()),
    onError: (err) => {
      logger.warn(
        { err },
        "service catalog projection skipped: [metrics.dora.*]/[ci.service.*] could not be loaded " +
          "or projected; existing service items are left as they were",
      );
    },
  });
  refresher.trigger();
  return refresher;
}
