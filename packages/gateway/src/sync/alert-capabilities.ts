// The capabilities only the monitoring syncs have: their own stored alerts, and how the owner's alerts
// name a service. And the one only the paging syncs have: to say that the newest incidents were read.
// Kept out of `sync-capabilities.ts`, which spreads them in. Items are written through `upsertItem`.
// Refused for every other service.

import type { Database } from "bun:sqlite";
import {
  DEFAULT_MONITORING_CONFIG,
  loadNimbusMonitoringFromConfigDir,
  type NimbusMonitoringToml,
} from "../config/monitoring-toml.ts";
import type { StoredEpisode } from "../connectors/monitoring/alert-episodes.ts";
import { MONITORING_SERVICES } from "../connectors/monitoring/monitoring-services.ts";
import { selectAlertEpisodes } from "../index/alert-episode-store.ts";
import { isPagingService, notePagesRead } from "../index/paging-read-store.ts";

export interface AlertSyncCapabilities {
  /**
   * This service's open alerts, and those that are over but were last seen after `sinceMs`, or after the time
   * `sinceByKey` has for their key.
   */
  alertEpisodes(sinceMs: number, sinceByKey?: ReadonlyMap<string, number>): StoredEpisode[];
  /** `[monitoring]` as it is now. */
  monitoringSettings(): NimbusMonitoringToml;
  /** The run that began then read this tool's incidents up to the newest one. */
  notePagesRead(startedAtMs: number): void;
}

export function buildAlertSyncCapabilities(
  db: Database,
  serviceId: string,
  opts: { readonly configDir?: string },
): AlertSyncCapabilities {
  const refused = refusingAlertSyncCapabilities((what) => {
    throw new Error(`${what} is not available to "${serviceId}".`);
  });
  if (isPagingService(serviceId)) {
    return {
      ...refused,
      notePagesRead: (startedAtMs) => notePagesRead(db, serviceId, startedAtMs),
    };
  }
  if (!MONITORING_SERVICES.has(serviceId)) return refused;
  return {
    ...refused,
    alertEpisodes: (sinceMs, sinceByKey) => selectAlertEpisodes(db, serviceId, sinceMs, sinceByKey),
    monitoringSettings: () =>
      opts.configDir === undefined
        ? DEFAULT_MONITORING_CONFIG
        : loadNimbusMonitoringFromConfigDir(opts.configDir),
  };
}

export function refusingAlertSyncCapabilities(
  refuse: (what: string) => never,
): AlertSyncCapabilities {
  return {
    alertEpisodes: () => refuse("alertEpisodes"),
    monitoringSettings: () => refuse("monitoringSettings"),
    notePagesRead: () => refuse("notePagesRead"),
  };
}
