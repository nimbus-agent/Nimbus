// The capabilities only the monitoring syncs have: their own stored alerts, and how the owner's alerts
// name a service. Kept out of `sync-capabilities.ts`, which spreads them in. Read-only; writes go through
// `upsertItem`. Refused for every other service.

import type { Database } from "bun:sqlite";
import {
  DEFAULT_MONITORING_CONFIG,
  loadNimbusMonitoringFromConfigDir,
  type NimbusMonitoringToml,
} from "../config/monitoring-toml.ts";
import type { StoredEpisode } from "../connectors/monitoring/alert-episodes.ts";
import { MONITORING_SERVICES } from "../connectors/monitoring/monitoring-services.ts";
import { selectAlertEpisodes } from "../index/alert-episode-store.ts";

export interface AlertSyncCapabilities {
  /** This service's open alerts, and those that are over but were last seen after `sinceMs`. */
  alertEpisodes(sinceMs: number): StoredEpisode[];
  /** `[monitoring]` as it is now. */
  monitoringSettings(): NimbusMonitoringToml;
}

export function buildAlertSyncCapabilities(
  db: Database,
  serviceId: string,
  opts: { readonly configDir?: string },
): AlertSyncCapabilities {
  if (!MONITORING_SERVICES.has(serviceId)) {
    return refusingAlertSyncCapabilities((what) => {
      throw new Error(`${what} is not available to "${serviceId}".`);
    });
  }
  return {
    alertEpisodes: (sinceMs) => selectAlertEpisodes(db, serviceId, sinceMs),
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
  };
}
