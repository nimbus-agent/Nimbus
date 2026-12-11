import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { upsertGraphEntityNamespaced } from "../graph/relationship-graph.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  DEFAULT_DEPLOY_ENVIRONMENTS,
  DEFAULT_EXCLUDE_PR_LABELS,
  DEFAULT_INCIDENT_WINDOW_MINUTES,
  NO_INCIDENT_BINDINGS,
  type ServiceConfig,
} from "../metrics/dora-config.ts";
import { findServiceEntity, listBoundServices } from "../ownership/ownership-store.ts";
import { projectDeclaredServices } from "./declared-projection.ts";

// A catalog-only `service:<id>` node is a DECLARED service, not a BOUND one: the ownership
// read surface must keep saying "does not name a bound service" for it.

const NOW = 1_800_000_000_000;

function svc(serviceId: string): ServiceConfig {
  return {
    serviceId,
    repos: [],
    pagerdutyServices: [],
    deployWorkflowPattern: /^[Dd]eploy/,
    incidentWindowMinutes: DEFAULT_INCIDENT_WINDOW_MINUTES,
    excludePrLabels: DEFAULT_EXCLUDE_PR_LABELS,
    deployEnvironments: DEFAULT_DEPLOY_ENVIRONMENTS,
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
  };
}

describe("ownership reads ignore catalog-only service nodes", () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  });

  test("findServiceEntity is null for a declared but unbound service", () => {
    projectDeclaredServices(db, [svc("search")], NOW);
    expect(findServiceEntity(db, "search")).toBeNull();
  });

  test("findServiceEntity still finds a bound service the catalog also wrote", () => {
    upsertGraphEntityNamespaced(db, {
      type: "service",
      externalId: "service:payments",
      label: "payments",
      service: "nimbus",
      writer: "ownership",
      metadata: {},
    });
    projectDeclaredServices(db, [svc("payments")], NOW);
    expect(findServiceEntity(db, "payments")?.label).toBe("payments");
  });

  test("listBoundServices lists only ownership-bound services", () => {
    upsertGraphEntityNamespaced(db, {
      type: "service",
      externalId: "service:payments",
      label: "payments",
      service: "nimbus",
      writer: "ownership",
      metadata: {},
    });
    upsertGraphEntityNamespaced(db, {
      type: "service",
      externalId: "sentry:pay-api",
      label: "pay-api",
      service: "sentry",
      writer: "symbols",
      metadata: {},
    });
    projectDeclaredServices(db, [svc("payments"), svc("search")], NOW);
    expect(listBoundServices(db)).toEqual(["payments"]);
  });
});
