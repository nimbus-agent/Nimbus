import type { Database } from "bun:sqlite";

import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { dbRun } from "../../db/write.ts";
import {
  DEFAULT_DEPLOY_WORKFLOW_PATTERN,
  DEFAULT_EXCLUDE_PR_LABELS,
  DEFAULT_INCIDENT_WINDOW_MINUTES,
  NO_INCIDENT_BINDINGS,
  type ServiceConfig,
} from "../../metrics/dora-config.ts";
import type { OncallIncident } from "../_lib/oncall-types.ts";

export const NOW = 1_800_000_000_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const ME = "person-me";
export const PD_SVC = "PSERVICE1";

export function db(): Database {
  return createMemoryIndexDb();
}

export function cfg(over: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    serviceId: "checkout",
    repos: [],
    pagerdutyServices: [PD_SVC],
    deployWorkflowPattern: new RegExp(DEFAULT_DEPLOY_WORKFLOW_PATTERN),
    incidentWindowMinutes: DEFAULT_INCIDENT_WINDOW_MINUTES,
    excludePrLabels: [...DEFAULT_EXCLUDE_PR_LABELS],
    deployEnvironments: ["prod"],
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
    ...over,
  };
}

export function incident(over: Partial<OncallIncident> = {}): OncallIncident {
  return {
    id: "pagerduty:inc-1",
    title: "Checkout 500s",
    url: null,
    status: "triggered",
    severity: "P1",
    urgency: "high",
    openedAtMs: NOW - 2 * HOUR,
    pagerdutyServiceId: PD_SVC,
    assigneeEmails: ["me@example.com"],
    ...over,
  };
}

/** One unresolved PagerDuty incident on {@link PD_SVC}, assigned to nobody. */
export function seedActiveIncident(d: Database, id: string, openedAtMs: number): void {
  dbRun(
    d,
    `INSERT INTO item (id, service, type, external_id, title, url, modified_at, author_id, metadata, synced_at)
     VALUES (?, 'pagerduty', 'incident', ?, ?, NULL, ?, NULL, ?, ?)`,
    [
      id,
      id,
      id,
      openedAtMs,
      JSON.stringify({
        status: "triggered",
        incidentId: id,
        assignee_emails: [],
        opened_at_ms: openedAtMs,
        pagerduty_service_id: PD_SVC,
      }),
      NOW,
    ],
  );
}
