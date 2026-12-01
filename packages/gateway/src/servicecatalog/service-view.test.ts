import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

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
import { recordRepoFiles } from "./repo-file-store.ts";
import { buildServiceViews, filterServiceViews, type ServiceView } from "./service-view.ts";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
});
afterEach(() => db.close());

type Repo = ServiceConfig["repos"][number];
const gh = (id: string): Repo => ({ provider: "github", providerId: id });

function declareServices(...services: [string, Repo[]][]): void {
  projectDeclaredServices(
    db,
    services.map(([serviceId, repos]) => ({
      serviceId,
      repos,
      pagerdutyServices: [],
      deployWorkflowPattern: /^[Dd]eploy/,
      incidentWindowMinutes: DEFAULT_INCIDENT_WINDOW_MINUTES,
      excludePrLabels: DEFAULT_EXCLUDE_PR_LABELS,
      deployEnvironments: DEFAULT_DEPLOY_ENVIRONMENTS,
      severityP1Aliases: [],
      ...NO_INCIDENT_BINDINGS,
    })),
    1,
  );
}

function files(urn: string, found: Record<string, string>): void {
  const rows = Object.entries(found).map(([path, content]) => ({
    path,
    status: "found" as const,
    content,
    sizeBytes: content.length,
    detail: null,
    fetchedAt: 1,
  }));
  recordRepoFiles(db, urn, rows);
}

function component(name: string, owner: string, extra = ""): string {
  return [
    "apiVersion: backstage.io/v1alpha1",
    "kind: Component",
    "metadata:",
    `  name: ${name}`,
    "spec:",
    `  owner: ${owner}`,
    "  lifecycle: production",
    "  system: billing",
    extra,
  ].join("\n");
}

const NL = String.fromCharCode(10);
const docs = (...d: string[]): string => d.join(`${NL}---${NL}`);
const byId = (views: readonly ServiceView[], id: string): ServiceView | undefined =>
  views.find((v) => v.id === id);

describe("buildServiceViews", () => {
  test("a declared service with no fetched repo files says so and has no owners", () => {
    declareServices(["pay", [gh("acme/pay")]]);
    const [v] = buildServiceViews(db);
    expect(v).toMatchObject({
      id: "pay",
      declared: true,
      sources: ["nimbus.toml"],
      repos: ["github:acme/pay"],
      owners: [],
      codeowners: "not fetched",
    });
  });

  test("a same-named Component gives the owner, system and lifecycle, each sourced", () => {
    declareServices(["pay", [gh("acme/pay")]]);
    files("github:acme/pay", {
      "catalog-info.yaml": component("pay", "group:default/payments-team"),
    });
    const v = byId(buildServiceViews(db), "pay");
    expect(v?.owners).toEqual([{ value: "group:default/payments-team", source: "catalog-info" }]);
    expect(v?.system).toEqual({ value: "billing", source: "catalog-info" });
    expect(v?.lifecycle).toEqual({ value: "production", source: "catalog-info" });
    expect(v?.sources).toEqual(["nimbus.toml", "catalog-info"]);
    expect(v?.codeowners).toBe("none");
  });

  test("CODEOWNERS catch-all owners stand in when there is no catalog-info owner", () => {
    declareServices(["pay", [gh("acme/pay")]]);
    files("github:acme/pay", { ".github/CODEOWNERS": "* @acme/payments\n/docs/ @acme/docs\n" });
    const v = byId(buildServiceViews(db), "pay");
    expect(v?.owners).toEqual([{ value: "@acme/payments", source: "CODEOWNERS" }]);
    expect(v?.codeowners).toBe("found");
    expect(v?.sources).toEqual(["nimbus.toml", "CODEOWNERS"]);
  });

  test("a CODEOWNERS without a catch-all gives no repo-level owner", () => {
    declareServices(["pay", [gh("acme/pay")]]);
    files("github:acme/pay", { CODEOWNERS: "/src/ @acme/api\n" });
    const v = byId(buildServiceViews(db), "pay");
    expect(v?.owners).toEqual([]);
    expect(v?.codeowners).toBe("found");
  });

  test("a catalog-info owner wins over CODEOWNERS, which is then not listed", () => {
    declareServices(["pay", [gh("acme/pay")]]);
    files("github:acme/pay", {
      "catalog-info.yaml": component("pay", "payments-team"),
      CODEOWNERS: "* @acme/payments\n",
    });
    const v = byId(buildServiceViews(db), "pay");
    expect(v?.owners).toEqual([{ value: "payments-team", source: "catalog-info" }]);
    expect(v?.codeowners).toBe("found");
  });

  test("a lone Component with another name merges when its repo binds one service", () => {
    declareServices(["pay", [gh("acme/pay")]]);
    files("github:acme/pay", { "catalog-info.yaml": component("payments-api", "team-a") });
    const views = buildServiceViews(db);
    expect(views.map((v) => v.id)).toEqual(["pay"]);
    expect(byId(views, "pay")?.owners).toEqual([{ value: "team-a", source: "catalog-info" }]);
  });

  test("the same lone Component in a repo bound to two services is its own service", () => {
    declareServices(["pay", [gh("acme/mono")]], ["web", [gh("acme/mono")]]);
    files("github:acme/mono", { "catalog-info.yaml": component("payments-api", "team-a") });
    const views = buildServiceViews(db);
    expect(views.map((v) => v.id)).toEqual(["pay", "web", "payments-api"]);
    expect(byId(views, "payments-api")).toMatchObject({
      declared: false,
      sources: ["catalog-info"],
      repos: ["github:acme/mono"],
      owners: [{ value: "team-a", source: "catalog-info" }],
    });
    expect(byId(views, "pay")?.owners).toEqual([]);
  });

  test("several Components in one repo: the matching one merges, the rest are their own", () => {
    declareServices(["pay", [gh("acme/pay")]]);
    files("github:acme/pay", {
      "catalog-info.yaml": docs(component("pay", "team-a"), component("Worker", "team-b")),
    });
    const views = buildServiceViews(db);
    expect(views.map((v) => v.id)).toEqual(["pay", "worker"]);
    expect(byId(views, "worker")?.owners).toEqual([{ value: "team-b", source: "catalog-info" }]);
  });

  test("a same-named Component in an unbound repo is absorbed with a note, never a second entry", () => {
    declareServices(["pay", [gh("acme/pay")]], ["web", [gh("acme/web")]]);
    files("github:acme/web", {
      "catalog-info.yaml": docs(component("web", "team-w"), component("pay", "team-p")),
    });
    const views = buildServiceViews(db);
    expect(views.filter((v) => v.id === "pay")).toHaveLength(1);
    const pay = byId(views, "pay");
    expect(pay?.owners).toEqual([{ value: "team-p", source: "catalog-info" }]);
    expect(pay?.notes).toContain(
      'catalog-info Component "pay" found in github:acme/web, which this service does not bind',
    );
  });

  test("Components of the same name in two repos merge into one catalog service", () => {
    declareServices(["pay", [gh("acme/a")]], ["web", [gh("acme/a")]]);
    files("github:acme/a", { "catalog-info.yaml": component("shared", "team-s") });
    files("github:acme/b", { "catalog-info.yaml": component("shared", "team-s") });
    const shared = buildServiceViews(db).filter((v) => v.id === "shared");
    expect(shared).toHaveLength(1);
    expect(shared[0]?.repos).toEqual(["github:acme/a", "github:acme/b"]);
    expect(shared[0]?.owners).toEqual([{ value: "team-s", source: "catalog-info" }]);
  });

  test("catalog-info.yml is read when there is no .yaml", () => {
    declareServices(["pay", [gh("acme/pay")]]);
    files("github:acme/pay", { "catalog-info.yml": component("pay", "team-y") });
    expect(byId(buildServiceViews(db), "pay")?.owners).toEqual([
      { value: "team-y", source: "catalog-info" },
    ]);
  });

  test("a malformed catalog-info keeps the service and becomes a note", () => {
    declareServices(["pay", [gh("acme/pay")]]);
    files("github:acme/pay", { "catalog-info.yaml": "a: [unclosed" });
    const v = byId(buildServiceViews(db), "pay");
    expect(v?.declared).toBe(true);
    expect(v?.notes).toEqual(["github:acme/pay: catalog-info: not valid YAML"]);
  });

  test("a service binding two repos unions their CODEOWNERS catch-all owners", () => {
    declareServices(["pay", [gh("acme/a"), gh("acme/b")]]);
    files("github:acme/a", { CODEOWNERS: "* @x @y\n" });
    files("github:acme/b", { CODEOWNERS: "* @y @z\n" });
    expect(byId(buildServiceViews(db), "pay")?.owners.map((o) => o.value)).toEqual([
      "@x",
      "@y",
      "@z",
    ]);
  });

  test("a GitLab CODEOWNERS with two sections gives both sections' catch-all owners", () => {
    declareServices(["pay", [{ provider: "gitlab", providerId: "g/pay" }]]);
    files("gitlab:g/pay", { CODEOWNERS: "[A]\n* @a\n[B]\n/ @nobody\n** @b\n" });
    expect(byId(buildServiceViews(db), "pay")?.owners.map((o) => o.value)).toEqual(["@a", "@b"]);
  });

  test("declared services come first, then by id", () => {
    declareServices(["zeta", [gh("acme/z")]], ["alpha", [gh("acme/a")]]);
    files("github:acme/x", { "catalog-info.yaml": component("beta", "t") });
    expect(buildServiceViews(db).map((v) => v.id)).toEqual(["alpha", "zeta", "beta"]);
  });
});

describe("review fixes", () => {
  test("a repo whose fetch failed is fetch failed, with the detail as a note, never none", () => {
    declareServices(["pay", [gh("acme/pay")]]);
    recordRepoFiles(db, "github:acme/pay", [
      {
        path: "CODEOWNERS",
        status: "error",
        content: null,
        sizeBytes: null,
        detail: "repository not found or not accessible",
        fetchedAt: 1,
      },
    ]);
    const v = byId(buildServiceViews(db), "pay");
    expect(v?.codeowners).toBe("fetch failed");
    expect(v?.notes).toContain("github:acme/pay: repository not found or not accessible");
  });

  test("a Bitbucket-only service is unsupported provider, not not fetched", () => {
    declareServices(["web", [{ provider: "bitbucket", providerId: "acme/web" }]]);
    expect(byId(buildServiceViews(db), "web")?.codeowners).toBe("unsupported provider");
  });

  test("a mixed-case declared id absorbs its Component and keeps its spelling", () => {
    declareServices(["Payments", [gh("acme/mono")]], ["web", [gh("acme/mono")]]);
    files("github:acme/mono", { "catalog-info.yaml": component("payments", "team-p") });
    const views = buildServiceViews(db);
    expect(views.map((v) => v.id)).toEqual(["Payments", "web"]);
    expect(byId(views, "Payments")?.owners).toEqual([{ value: "team-p", source: "catalog-info" }]);
  });

  test("owned-by compares Backstage refs by kind, namespace and name, defaulting group and default", () => {
    declareServices(["a", [gh("acme/a")]], ["b", [gh("acme/b")]], ["c", [gh("acme/c")]]);
    files("github:acme/a", { "catalog-info.yaml": component("a", "payments-team") });
    files("github:acme/b", { "catalog-info.yaml": component("b", "user:default/payments-team") });
    files("github:acme/c", { "catalog-info.yaml": component("c", "group:other/payments-team") });
    const views = buildServiceViews(db);
    const ids = (ownedBy: string) => filterServiceViews(views, { ownedBy }).map((v) => v.id);
    expect(ids("group:default/payments-team")).toEqual(["a"]);
    expect(ids("group:payments-team")).toEqual(["a"]);
    expect(ids("payments-team")).toEqual(["a"]);
    expect(ids("user:payments-team")).toEqual(["b"]);
    expect(ids("group:other/payments-team")).toEqual(["c"]);
  });
});

describe("filterServiceViews", () => {
  function seeded(): ServiceView[] {
    declareServices(
      ["pay", [gh("acme/pay")]],
      ["web", [gh("acme/web")]],
      ["ops", [gh("acme/ops")]],
    );
    files("github:acme/pay", {
      "catalog-info.yaml": component("pay", "group:default/payments-team"),
    });
    files("github:acme/web", { CODEOWNERS: "* @acme/payments\n" });
    files("github:acme/x", { "catalog-info.yaml": component("extra", "payments") });
    return buildServiceViews(db);
  }

  test("owned-by matches a full ref, its name part, or an exact handle, case-insensitively", () => {
    const views = seeded();
    const ids = (ownedBy: string) => filterServiceViews(views, { ownedBy }).map((v) => v.id);
    expect(ids("Group:Default/Payments-Team")).toEqual(["pay"]);
    expect(ids("payments-team")).toEqual(["pay"]);
    expect(ids("@ACME/payments")).toEqual(["web"]);
    expect(ids("payments")).toEqual(["extra"]);
    expect(ids("team")).toEqual([]);
  });

  test("declared and source narrow the list", () => {
    const views = seeded();
    expect(filterServiceViews(views, { declared: true }).map((v) => v.id)).toEqual([
      "ops",
      "pay",
      "web",
    ]);
    expect(filterServiceViews(views, { declared: false }).map((v) => v.id)).toEqual(["extra"]);
    expect(filterServiceViews(views, { source: "catalog-info" }).map((v) => v.id)).toEqual([
      "pay",
      "extra",
    ]);
    expect(filterServiceViews(views, { source: "CODEOWNERS" }).map((v) => v.id)).toEqual(["web"]);
  });
});

describe("S1b review: dialect-aware CODEOWNERS", () => {
  test("an unreadable higher-priority CODEOWNERS is fetch failed, never a lower file or none", () => {
    declareServices(["pay", [gh("acme/pay")]]);
    recordRepoFiles(db, "github:acme/pay", [
      {
        path: ".github/CODEOWNERS",
        status: "over_cap",
        content: null,
        sizeBytes: 99_999,
        detail: null,
        fetchedAt: 1,
      },
      {
        path: "CODEOWNERS",
        status: "found",
        content: "* @root",
        sizeBytes: 7,
        detail: null,
        fetchedAt: 1,
      },
    ]);
    const v = byId(buildServiceViews(db), "pay");
    expect(v?.owners).toEqual([]);
    expect(v?.codeowners).toBe("fetch failed");
  });

  test("a GitLab repo's CODEOWNERS is read in GitLab's dialect", () => {
    declareServices(["pay", [{ provider: "gitlab", providerId: "g/pay" }]]);
    files("gitlab:g/pay", { CODEOWNERS: ["[Core] @core", "*"].join(NL) });
    expect(byId(buildServiceViews(db), "pay")?.owners).toEqual([
      { value: "@core", source: "CODEOWNERS" },
    ]);
  });
});

describe("PR review fixes", () => {
  test("two declared ids that differ only by case are two services", () => {
    declareServices(["Payments", [gh("acme/pay")]], ["payments", [gh("acme/pay2")]]);
    expect(buildServiceViews(db).map((v) => v.id)).toEqual(["Payments", "payments"]);
  });

  test("a component name matches the exact-case declared id first", () => {
    declareServices(["Payments", [gh("acme/a")]], ["payments", [gh("acme/b")]]);
    files("github:acme/c", { "catalog-info.yaml": component("payments", "team-p") });
    const views = buildServiceViews(db);
    expect(byId(views, "payments")?.owners).toEqual([{ value: "team-p", source: "catalog-info" }]);
    expect(byId(views, "Payments")?.owners).toEqual([]);
  });

  test("one fetched repo without CODEOWNERS and one unfetched repo is not fetched, never none", () => {
    declareServices(["pay", [gh("acme/a"), gh("acme/b")]]);
    files("github:acme/a", { "README.md": "x" });
    expect(byId(buildServiceViews(db), "pay")?.codeowners).toBe("not fetched");
  });

  test("one fetched repo and one failed repo is fetch failed, never none", () => {
    declareServices(["pay", [gh("acme/a"), gh("acme/b")]]);
    files("github:acme/a", { "README.md": "x" });
    recordRepoFiles(db, "github:acme/b", [
      {
        path: "catalog-info.yaml",
        status: "error",
        content: null,
        sizeBytes: null,
        detail: "HTTP 500",
        fetchedAt: 1,
      },
    ]);
    expect(byId(buildServiceViews(db), "pay")?.codeowners).toBe("fetch failed");
  });
});
