import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import {
  deterministicGraphEntityId,
  graphRelationExists,
  readEntityMetadata,
  upsertGraphEntityNamespaced,
} from "../graph/relationship-graph.ts";
import { itemPrimaryKey, upsertIndexedItem } from "../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  DEFAULT_DEPLOY_ENVIRONMENTS,
  DEFAULT_EXCLUDE_PR_LABELS,
  DEFAULT_INCIDENT_WINDOW_MINUTES,
  NO_INCIDENT_BINDINGS,
  type ServiceConfig,
} from "../metrics/dora-config.ts";
import { projectDeclaredServices, serviceExternalId } from "./declared-projection.ts";

const NOW = 1_800_000_000_000;

function svc(serviceId: string, over: Partial<ServiceConfig> = {}): ServiceConfig {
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
    ...over,
  };
}

const PAYMENTS = svc("payments", {
  repos: [{ provider: "github", providerId: "acme/pay" }],
  sentryProjects: ["pay-api"],
});
const SEARCH = svc("search");

function itemRow(
  db: Database,
  serviceId: string,
): { type: string; body: string; modified_at: number } | null {
  return db
    .query("SELECT type, body, modified_at FROM item WHERE id = ?")
    .get(itemPrimaryKey("nimbus", serviceExternalId(serviceId))) as {
    type: string;
    body: string;
    modified_at: number;
  } | null;
}

function nodeMetadata(db: Database, externalId: string): string | null {
  const row = db
    .query("SELECT metadata FROM graph_entity WHERE type = 'service' AND external_id = ?")
    .get(externalId) as { metadata: string | null } | null;
  return row?.metadata ?? null;
}

describe("projectDeclaredServices", () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  });

  test("projects one service item per config", () => {
    const s = projectDeclaredServices(db, [PAYMENTS, SEARCH], NOW);
    expect(s).toEqual({ written: 2, unchanged: 0, removed: 0, linked: 0 });
    const pay = itemRow(db, "payments");
    expect(pay?.type).toBe("service");
    expect(pay?.body).toContain("Repos: github:acme/pay");
    expect(pay?.body).toContain("Sentry: pay-api");
    expect(itemRow(db, "search")?.body).toContain("Service search");
  });

  test("writes the catalog namespace on service:<id>", () => {
    projectDeclaredServices(db, [PAYMENTS], NOW);
    expect(readEntityMetadata(nodeMetadata(db, "service:payments"), "catalog")).toEqual({
      declared: true,
      sources: ["nimbus.toml"],
    });
  });

  test("keeps the ownership namespace", () => {
    upsertGraphEntityNamespaced(db, {
      type: "service",
      externalId: "service:payments",
      label: "payments",
      service: "nimbus",
      writer: "ownership",
      metadata: { owners: 3 },
    });
    projectDeclaredServices(db, [PAYMENTS], NOW);
    expect(readEntityMetadata(nodeMetadata(db, "service:payments"), "ownership")).toEqual({
      owners: 3,
    });
  });

  test("identical config is a no-op", () => {
    projectDeclaredServices(db, [PAYMENTS, SEARCH], NOW);
    const s = projectDeclaredServices(db, [PAYMENTS, SEARCH], NOW + 1000);
    expect(s.written).toBe(0);
    expect(s.unchanged).toBe(2);
    expect(itemRow(db, "payments")?.modified_at).toBe(NOW);
  });

  test("changed binding rewrites", () => {
    projectDeclaredServices(db, [PAYMENTS], NOW);
    const s = projectDeclaredServices(
      db,
      [{ ...PAYMENTS, pagerdutyServices: ["PXYZ"] }],
      NOW + 1000,
    );
    expect(s.written).toBe(1);
    expect(itemRow(db, "payments")?.modified_at).toBe(NOW + 1000);
    expect(itemRow(db, "payments")?.body).toContain("PagerDuty: PXYZ");
  });

  test("links existing sentry and openapi nodes, never stubs", () => {
    const first = projectDeclaredServices(db, [PAYMENTS], NOW);
    expect(first.linked).toBe(0);
    expect(nodeMetadata(db, "sentry:pay-api")).toBeNull();

    const sentryNode = upsertGraphEntityNamespaced(db, {
      type: "service",
      externalId: "sentry:pay-api",
      label: "pay-api",
      service: "sentry",
      writer: "symbols",
      metadata: {},
    });
    const openapiNode = upsertGraphEntityNamespaced(db, {
      type: "service",
      externalId: "openapi:service:payments",
      label: "payments",
      service: "github",
      writer: "symbols",
      metadata: {},
    });
    const second = projectDeclaredServices(db, [PAYMENTS], NOW + 1000);
    const catalogNode = deterministicGraphEntityId("service", "service:payments");
    expect(graphRelationExists(db, sentryNode, catalogNode, "belongs_to")).toBe(true);
    expect(graphRelationExists(db, openapiNode, catalogNode, "belongs_to")).toBe(true);
    expect(second.linked).toBe(2);
  });

  test("removes a service no longer declared", () => {
    projectDeclaredServices(db, [PAYMENTS, SEARCH], NOW);
    const s = projectDeclaredServices(db, [PAYMENTS], NOW + 1000);
    expect(s.removed).toBe(1);
    expect(itemRow(db, "search")).toBeNull();
    expect(readEntityMetadata(nodeMetadata(db, "service:search"), "catalog")).toEqual({
      declared: false,
      sources: [],
    });
  });

  test("re-adding restores", () => {
    projectDeclaredServices(db, [PAYMENTS, SEARCH], NOW);
    projectDeclaredServices(db, [PAYMENTS], NOW + 1000);
    projectDeclaredServices(db, [PAYMENTS, SEARCH], NOW + 2000);
    expect(itemRow(db, "search")?.type).toBe("service");
    expect(readEntityMetadata(nodeMetadata(db, "service:search"), "catalog")).toEqual({
      declared: true,
      sources: ["nimbus.toml"],
    });
  });

  test("does not touch other nimbus items", () => {
    upsertIndexedItem(db, {
      service: "nimbus",
      type: "glossary_term",
      externalId: "glossary:cdr",
      title: "CDR",
      bodyPreview: "Change Data Record",
      modifiedAt: NOW,
      syncedAt: NOW,
    });
    projectDeclaredServices(db, [PAYMENTS], NOW);
    projectDeclaredServices(db, [], NOW + 1000);
    const glossary = db
      .query("SELECT 1 FROM item WHERE id = ?")
      .get(itemPrimaryKey("nimbus", "glossary:cdr"));
    expect(glossary).not.toBeNull();
    expect(itemRow(db, "payments")).toBeNull();
  });
});
