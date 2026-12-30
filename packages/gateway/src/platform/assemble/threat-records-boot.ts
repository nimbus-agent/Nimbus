// The records of security threats, put together at the gateway's start (Phase 12, I75).

import type { Database } from "bun:sqlite";
import type { Logger } from "pino";

import { loadNimbusIncidentFromConfigDir } from "../../config/incident-toml.ts";
import { loadNimbusServiceConfigsFromConfigDir } from "../../config/nimbus-toml.ts";
import { createThreatEngine, type ThreatEngine } from "../../incident/threat-engine.ts";
import { THREAT_SOURCES } from "../../incident/threat-sources.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import { showIgnoringFailure } from "../notifications/notifications-runtime.ts";
import type { PlatformPaths } from "../paths.ts";
import type { NotificationService } from "../types.ts";

/** Like the incident engine it is given no dispatcher, executor, egress sink, Vault or model. */
export function createThreatRecords(args: {
  readonly db: Database;
  readonly paths: Pick<PlatformPaths, "configDir" | "demo">;
  readonly notifications: NotificationService;
  readonly syncLogger: Pick<Logger, "warn">;
  readonly syncScheduler: Pick<SyncScheduler, "getStatus">;
}): ThreatEngine {
  const { db, paths, notifications, syncLogger, syncScheduler } = args;
  return createThreatEngine({
    db,
    now: Date.now,
    readConfig: () => loadNimbusIncidentFromConfigDir(paths.configDir),
    loadServiceConfigs: () => loadNimbusServiceConfigsFromConfigDir(paths.configDir),
    isSyncing: () =>
      THREAT_SOURCES.some(({ service }) =>
        syncScheduler.getStatus(service).some((s) => s.status === "syncing"),
      ),
    notify: (title, body) => void showIgnoringFailure(notifications, title, body),
    demo: paths.demo === true,
    logger: syncLogger,
  });
}
