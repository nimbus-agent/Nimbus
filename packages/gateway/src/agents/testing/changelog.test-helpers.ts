import type { Database } from "bun:sqlite";
import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import {
  DEFAULT_DEPLOY_WORKFLOW_PATTERN,
  NO_INCIDENT_BINDINGS,
  type ServiceConfig,
} from "../../metrics/dora-config.ts";

export const DAY = 86_400_000;

/**
 * The REAL migrated schema, not a hand-written `CREATE TABLE item`.
 *
 * `selectDeployments` JOINs `deployment_items`, so a hand-written `item`-only schema makes the
 * "an empty index yields zero counts, not an error" test below throw an SQLite error instead of
 * proving what it claims — the exact trap the Task 2 integration test was written to avoid.
 */
export function emptyDb(): Database {
  return createMemoryIndexDb();
}

export function serviceConfig(overrides: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    serviceId: "payments",
    repos: [{ provider: "github", providerId: "org/payments" }],
    pagerdutyServices: ["PD123"],
    deployWorkflowPattern: new RegExp(DEFAULT_DEPLOY_WORKFLOW_PATTERN),
    incidentWindowMinutes: 60,
    excludePrLabels: [],
    deployEnvironments: ["prod"],
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
    ...overrides,
  };
}
