import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { parseNimbusDoraToml } from "../config/service-config-toml.ts";
import { itemPrimaryKey } from "../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  DEFAULT_DEPLOY_ENVIRONMENTS,
  DEFAULT_EXCLUDE_PR_LABELS,
  DEFAULT_INCIDENT_WINDOW_MINUTES,
  NO_INCIDENT_BINDINGS,
  type ServiceConfig,
} from "../metrics/dora-config.ts";
import { projectDeclaredServices } from "./declared-projection.ts";

describe("unclosed service table header", () => {
  test("throws rather than silently dropping the service", () => {
    expect(() =>
      parseNimbusDoraToml(`[metrics.dora.billing\nrepos = ["github:acme/billing"]\n`),
    ).toThrow(/unclosed table header/);
  });

  test("an unrelated unclosed header is not this parser's business", () => {
    expect(() =>
      parseNimbusDoraToml(`[other.section\n[metrics.dora.ok]\nrepos = ["github:acme/ok"]\n`),
    ).not.toThrow();
  });
});

describe("service item body cap", () => {
  test("a service with many bindings keeps its last binding searchable", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const repos = Array.from({ length: 60 }, (_, i) => ({
      provider: "github" as const,
      providerId: `acme/repository-number-${String(i)}`,
    }));
    const svc: ServiceConfig = {
      serviceId: "big",
      repos,
      pagerdutyServices: [],
      deployWorkflowPattern: /^[Dd]eploy/,
      incidentWindowMinutes: DEFAULT_INCIDENT_WINDOW_MINUTES,
      excludePrLabels: DEFAULT_EXCLUDE_PR_LABELS,
      deployEnvironments: DEFAULT_DEPLOY_ENVIRONMENTS,
      severityP1Aliases: [],
      ...NO_INCIDENT_BINDINGS,
      chatAliases: ["the-last-alias"],
    };
    projectDeclaredServices(db, [svc], 1);
    const row = db
      .query("SELECT body FROM item WHERE id = ?")
      .get(itemPrimaryKey("nimbus", "service:big")) as { body: string };
    expect(row.body).toContain("acme/repository-number-59");
    expect(row.body).toContain("Chat aliases: the-last-alias");
  });
});
