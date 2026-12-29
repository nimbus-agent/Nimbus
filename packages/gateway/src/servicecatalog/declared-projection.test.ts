import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import {
  deterministicGraphEntityId,
  graphRelationExists,
  readEntityMetadata,
  upsertGraphEntityNamespaced,
  upsertGraphRelation,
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

  test("alert_services are searchable, and a service without them keeps the row it had", () => {
    projectDeclaredServices(db, [svc("cart", { alertServices: ["cart-api"] }), SEARCH], NOW);
    expect(itemRow(db, "cart")?.body).toBe("Service cart\nAlert services: cart-api");
    const metadata = (id: string): string =>
      (
        db
          .query("SELECT metadata FROM item WHERE id = ?")
          .get(itemPrimaryKey("nimbus", serviceExternalId(id))) as { metadata: string }
      ).metadata;
    expect(metadata("cart")).toContain("alert_services");
    expect(metadata("search")).not.toContain("alert_services");
  });

  test("cloudwatch_alarms are searchable, and a service without them keeps the row it had", () => {
    projectDeclaredServices(db, [svc("cart", { cloudwatchAlarms: ["cart-*"] }), SEARCH], NOW);
    expect(itemRow(db, "cart")?.body).toBe("Service cart\nCloudWatch alarms: cart-*");
    const stored = db
      .query("SELECT metadata FROM item WHERE id = ?")
      .get(itemPrimaryKey("nimbus", serviceExternalId("search"))) as { metadata: string };
    expect(stored.metadata).not.toContain("cloudwatch_alarms");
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

  describe("link retraction", () => {
    function sentryNode(slug: string): string {
      return upsertGraphEntityNamespaced(db, {
        type: "service",
        externalId: `sentry:${slug}`,
        label: slug,
        service: "sentry",
        writer: "symbols",
        metadata: {},
      });
    }
    const catalog = (id: string) => deterministicGraphEntityId("service", `service:${id}`);

    test("unbinding a slug removes the link", () => {
      const node = sentryNode("pay-api");
      projectDeclaredServices(db, [PAYMENTS], NOW);
      expect(graphRelationExists(db, node, catalog("payments"), "belongs_to")).toBe(true);
      projectDeclaredServices(db, [{ ...PAYMENTS, sentryProjects: [] }], NOW + 1000);
      expect(graphRelationExists(db, node, catalog("payments"), "belongs_to")).toBe(false);
    });

    test("moving a slug to another service moves the link", () => {
      const node = sentryNode("pay-api");
      projectDeclaredServices(db, [PAYMENTS, SEARCH], NOW);
      projectDeclaredServices(
        db,
        [
          { ...PAYMENTS, sentryProjects: [] },
          { ...SEARCH, sentryProjects: ["pay-api"] },
        ],
        NOW + 1000,
      );
      expect(graphRelationExists(db, node, catalog("payments"), "belongs_to")).toBe(false);
      expect(graphRelationExists(db, node, catalog("search"), "belongs_to")).toBe(true);
    });

    test("removing a service removes its links", () => {
      const node = sentryNode("pay-api");
      projectDeclaredServices(db, [PAYMENTS], NOW);
      projectDeclaredServices(db, [], NOW + 1000);
      expect(graphRelationExists(db, node, catalog("payments"), "belongs_to")).toBe(false);
    });

    test("an unchanged link keeps its created_at", () => {
      const node = sentryNode("pay-api");
      projectDeclaredServices(db, [PAYMENTS], NOW);
      projectDeclaredServices(db, [PAYMENTS], NOW + 1000);
      const row = db
        .query(
          "SELECT created_at FROM graph_relation WHERE from_id = ? AND to_id = ? AND type = 'belongs_to'",
        )
        .get(node, catalog("payments")) as { created_at: number } | null;
      expect(row?.created_at).toBe(NOW);
    });

    test("leaves repo -> service belongs_to edges alone", () => {
      const repo = upsertGraphEntityNamespaced(db, {
        type: "repo",
        externalId: "github:acme/pay",
        label: "acme/pay",
        service: "github",
        writer: "ownership",
        metadata: {},
      });
      projectDeclaredServices(db, [PAYMENTS], NOW);
      upsertGraphRelation(db, repo, catalog("payments"), "belongs_to", NOW);
      projectDeclaredServices(db, [], NOW + 1000);
      expect(graphRelationExists(db, repo, catalog("payments"), "belongs_to")).toBe(true);
    });
  });

  describe("embedding freshness", () => {
    const itemId = itemPrimaryKey("nimbus", "service:payments");
    function seedChunk(): void {
      db.run(
        `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
         VALUES (?, 0, 'old', 1, 'm', 384, ?)`,
        [itemId, NOW],
      );
    }
    const chunks = (): number =>
      (
        db.query("SELECT COUNT(*) AS n FROM embedding_chunk WHERE item_id = ?").get(itemId) as {
          n: number;
        }
      ).n;

    test("a changed binding drops the stale vectors", () => {
      projectDeclaredServices(db, [PAYMENTS], NOW);
      seedChunk();
      projectDeclaredServices(db, [{ ...PAYMENTS, pagerdutyServices: ["PXYZ"] }], NOW + 1000);
      expect(chunks()).toBe(0);
    });

    test("an unchanged config keeps the vectors", () => {
      projectDeclaredServices(db, [PAYMENTS], NOW);
      seedChunk();
      projectDeclaredServices(db, [PAYMENTS], NOW + 1000);
      expect(chunks()).toBe(1);
    });
  });
});
