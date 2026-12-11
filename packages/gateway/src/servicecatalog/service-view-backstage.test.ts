import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { upsertIndexedItem } from "../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  DEFAULT_DEPLOY_ENVIRONMENTS,
  DEFAULT_EXCLUDE_PR_LABELS,
  DEFAULT_INCIDENT_WINDOW_MINUTES,
  NO_INCIDENT_BINDINGS,
} from "../metrics/dora-config.ts";
import { projectDeclaredServices } from "./declared-projection.ts";
import { recordRepoFiles } from "./repo-file-store.ts";
import { buildServiceViews, filterServiceViews, type ServiceView } from "./service-view.ts";

const NOW = 1_700_000_000_000;
let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
});
afterEach(() => db.close());

function declareServices(...services: [string, string[], string | null][]): void {
  projectDeclaredServices(
    db,
    services.map(([serviceId, repos, catalogRef]) => ({
      serviceId,
      repos: repos.map((providerId) => ({ provider: "github" as const, providerId })),
      pagerdutyServices: [],
      deployWorkflowPattern: /^[Dd]eploy/,
      incidentWindowMinutes: DEFAULT_INCIDENT_WINDOW_MINUTES,
      excludePrLabels: DEFAULT_EXCLUDE_PR_LABELS,
      deployEnvironments: DEFAULT_DEPLOY_ENVIRONMENTS,
      severityP1Aliases: [],
      ...NO_INCIDENT_BINDINGS,
      catalogRef,
    })),
    NOW,
  );
}

function backstage(
  name: string,
  o: { namespace?: string; kind?: string; owner?: string; system?: string; repos?: string[] } = {},
): void {
  const kind = o.kind ?? "Component";
  const namespace = o.namespace ?? "default";
  upsertIndexedItem(db, {
    service: "backstage",
    type: "catalog_entity",
    externalId: `${kind}:${namespace}/${name}`.toLowerCase(),
    title: name,
    bodyPreview: "",
    url: null,
    canonicalUrl: null,
    modifiedAt: NOW,
    authorId: null,
    metadata: {
      kind,
      namespace,
      name,
      owner: o.owner ?? null,
      system: o.system ?? null,
      lifecycle: "production",
      repos: o.repos ?? [],
    },
    pinned: false,
    syncedAt: NOW,
  });
}

function catalogInfo(urn: string, name: string, owner: string, system?: string): void {
  const yaml = [
    "apiVersion: backstage.io/v1alpha1",
    "kind: Component",
    "metadata:",
    `  name: ${name}`,
    "spec:",
    "  type: service",
    `  owner: ${owner}`,
    ...(system === undefined ? [] : [`  system: ${system}`]),
  ].join(String.fromCharCode(10));
  recordRepoFiles(db, urn, [
    {
      path: "catalog-info.yaml",
      status: "found",
      content: yaml,
      sizeBytes: yaml.length,
      detail: null,
      fetchedAt: NOW,
    },
  ]);
}

const byId = (views: readonly ServiceView[], id: string) => views.find((v) => v.id === id);

describe("Backstage in the service view", () => {
  test("Backstage wins over catalog-info field by field; both sources listed", () => {
    declareServices(["pay", ["acme/pay"], null]);
    catalogInfo("github:acme/pay", "pay", "group:file-team", "file-system");
    backstage("pay", { owner: "group:bs-team" });
    const v = byId(buildServiceViews(db), "pay");
    expect(v?.sources).toEqual(["nimbus.toml", "backstage", "catalog-info"]);
    expect(v?.owners).toEqual([{ value: "group:bs-team", source: "backstage" }]);
    expect(v?.system).toEqual({ value: "file-system", source: "catalog-info" });
    expect(v?.lifecycle).toEqual({ value: "production", source: "backstage" });
    expect(v?.catalogRef).toBeNull();
  });

  test("catalog_ref absorbs a differently named Component", () => {
    declareServices(["payments", ["acme/pay"], "component:default/pay-v2"]);
    backstage("pay-v2", { owner: "group:bs-team" });
    const views = buildServiceViews(db);
    expect(byId(views, "payments")?.owners).toEqual([
      { value: "group:bs-team", source: "backstage" },
    ]);
    expect(byId(views, "payments")?.catalogRef).toBe("component:default/pay-v2");
    expect(byId(views, "pay-v2")).toBeUndefined();
  });

  test("a declared service with a catalog_ref does not name-match", () => {
    declareServices(["payments", ["acme/pay"], "component:default/pay-v2"]);
    backstage("payments", { owner: "group:other" });
    const views = buildServiceViews(db);
    expect(byId(views, "payments")?.owners).toEqual([]);
    expect(byId(views, "payments")?.notes).toContain(
      "catalog_ref component:default/pay-v2 matches no Backstage entity",
    );
    expect(byId(views, "default/payments")?.sources).toEqual(["backstage"]);
  });

  test("two declared services with the same catalog_ref: neither absorbs it, no name fallthrough", () => {
    declareServices(
      ["pay", ["acme/pay"], "component:default/pay"],
      ["pay2", [], "component:default/pay"],
    );
    backstage("pay", { owner: "group:bs-team" });
    const views = buildServiceViews(db);
    for (const id of ["pay", "pay2"]) {
      expect(byId(views, id)?.owners).toEqual([]);
      expect(byId(views, id)?.notes).toContain(
        "catalog_ref component:default/pay is claimed by more than one declared service; none uses it",
      );
    }
    expect(views.filter((v) => !v.declared).map((v) => v.id)).toEqual(["default/pay"]);
  });

  test("a Backstage-only service: its ref, its repos, and an unfetched repo reads not fetched", () => {
    backstage("ledger", { owner: "group:fin", repos: ["github:acme/ledger"] });
    const v = byId(buildServiceViews(db), "ledger");
    expect(v).toMatchObject({
      declared: false,
      sources: ["backstage"],
      repos: ["github:acme/ledger"],
      catalogRef: "component:default/ledger",
      codeowners: "not fetched",
    });
  });

  test("same name in two namespaces: default absorbs by name, the other is ns/name; ids stay unique", () => {
    declareServices(["payments", ["acme/pay"], null]);
    backstage("payments", { namespace: "staging", owner: "group:s" });
    backstage("payments", { owner: "group:d" });
    const views = buildServiceViews(db);
    expect(byId(views, "payments")?.owners).toEqual([{ value: "group:d", source: "backstage" }]);
    expect(byId(views, "staging/payments")?.owners).toEqual([
      { value: "group:s", source: "backstage" },
    ]);
    expect(new Set(views.map((v) => v.id)).size).toBe(views.length);
  });

  test("a Backstage-only Component merges with a same-named catalog-info Component", () => {
    backstage("ledger", { owner: "group:fin" });
    catalogInfo("github:acme/ledger", "ledger", "group:file-team", "money");
    const v = byId(buildServiceViews(db), "ledger");
    expect(v?.sources).toEqual(["backstage", "catalog-info"]);
    expect(v?.owners).toEqual([{ value: "group:fin", source: "backstage" }]);
    expect(v?.system).toEqual({ value: "money", source: "catalog-info" });
  });

  test("Systems and Groups are not services; --source backstage filters", () => {
    backstage("billing", { kind: "System" });
    backstage("fin", { kind: "Group" });
    backstage("ledger", { owner: "group:fin" });
    declareServices(["pay", ["acme/pay"], null]);
    const views = buildServiceViews(db);
    expect(views.map((v) => v.id)).toEqual(["pay", "ledger"]);
    expect(filterServiceViews(views, { source: "backstage" }).map((v) => v.id)).toEqual(["ledger"]);
  });
});
