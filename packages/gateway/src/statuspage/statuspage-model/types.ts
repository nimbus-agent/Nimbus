/** The status page's model, as the renderer and the push read it. Types only. */

import type { ServiceConfig } from "../../metrics/dora-config.ts";

export type SourceId = "pagerduty" | "jsm";

export type StatuspageIncidentKind = "pagerduty_incident" | "jsm_alert";
export type StatuspageIncidentsStatus = "open" | "none_open" | "no_data";

export interface StatuspageIncident {
  kind: StatuspageIncidentKind;
  /** The provider's short id (never an item id), capped. */
  ref: string;
  status: string | null;
  /** PagerDuty priority name or JSM alert priority. */
  severity: string | null;
  urgency: string | null;
  /** The configured service id the incident is bound to, else null. */
  service: string | null;
  openedAtMs: number | null;
  /** Only with `titles`. E-mail addresses and URLs are removed from it. */
  title?: string;
  /** Only with `links`: an http(s) URL of the source system. */
  url?: string;
}

export interface StatuspageSource {
  source: SourceId;
  indexed: boolean;
  lastSyncMs: number | null;
  stale: boolean;
  open: number;
}

export interface StatuspageShift {
  source: SourceId;
  /** A display name, or null when only an e-mail address is known (the page then says "on call"). */
  name: string | null;
  schedule: string | null;
  policy: string | null;
  level: number | null;
  startMs: number | null;
  endMs: number | null;
}

export interface StatuspageDoraCell {
  value: number | null;
  unit: string;
  sample: number;
  gap: string | null;
}

export interface StatuspageDoraRow {
  service: string;
  deployment_frequency: StatuspageDoraCell;
  lead_time_for_changes: StatuspageDoraCell;
  change_failure_rate: StatuspageDoraCell;
  mttr: StatuspageDoraCell;
}

export interface StatuspageOnCallSource {
  source: SourceId;
  oldestFetchedMs: number | null;
  stale: boolean;
}

export interface StatuspageModel {
  generatedAtMs: number;
  generatedAt: string;
  options: { services: string[]; titles: boolean; links: boolean };
  incidents: {
    status: StatuspageIncidentsStatus;
    total: number;
    items: StatuspageIncident[];
    sources: StatuspageSource[];
  };
  onCall: {
    status: "ok" | "none_on_call" | "no_match" | "no_data";
    shifts: StatuspageShift[];
    next: StatuspageShift[];
    sources: StatuspageOnCallSource[];
  };
  dora: {
    status: "ok" | "no_services" | "config_error";
    windowDays: number;
    rows: StatuspageDoraRow[];
  };
  gaps: string[];
}

export interface StatuspageOptions {
  nowMs: number;
  /** Configured service ids to restrict the page to; empty = every configured service. */
  services?: readonly string[];
  titles?: boolean;
  links?: boolean;
  serviceConfigs: ReadonlyMap<string, ServiceConfig>;
  /** Set when `nimbus.toml`'s service blocks could not be read. */
  configError?: boolean;
}

export type AlertRow = { id: string; title: string; metadata: string | null };
export type OpenAlert = { row: AlertRow; meta: Record<string, unknown> };

export type ServiceFilter = { pd: Set<string>; tags: Set<string> };
