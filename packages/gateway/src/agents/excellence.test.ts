import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { extractPrMetadataForIndex } from "../connectors/github-sync.ts";
import { NO_INCIDENT_BINDINGS, type ServiceConfig } from "../metrics/dora-config.ts";
import { projectDeclaredServices } from "../servicecatalog/declared-projection.ts";
import { recordRepoFiles } from "../servicecatalog/repo-file-store.ts";
import { runExcellence } from "./excellence.ts";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

function cfg(id: string, repos: string[], extra: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    serviceId: id,
    repos: repos.map((providerId) => ({ provider: "github" as const, providerId })),
    pagerdutyServices: [],
    deployWorkflowPattern: /^[Dd]eploy/,
    incidentWindowMinutes: 60,
    excludePrLabels: [],
    deployEnvironments: ["prod"],
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
    ...extra,
  };
}

function pr(db: Database, id: string, repo: string, mergedAt: number): void {
  const meta = extractPrMetadataForIndex(
    repo,
    { number: 1, state: "closed", merged: true, merged_at: new Date(mergedAt).toISOString() },
    NOW,
  );
  db.run(
    "INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at) VALUES (?, 'github', 'pr', ?, 'x', ?, ?, ?)",
    [id, id, mergedAt, JSON.stringify(meta), NOW],
  );
}

function deploy(db: Database, id: string, service: string): void {
  db.run(
    "INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at) VALUES (?, 'github', 'deployment', ?, 'd', ?, '{}', ?)",
    [id, id, NOW - DAY, NOW],
  );
  db.run(
    "INSERT INTO deployment_items (id, provider, nimbus_service_id, environment, sha, ref, started_at_ms, conclusion, created_at) VALUES (?, 'github-actions', ?, 'prod', '', 'main', ?, 'success', ?)",
    [id, service, NOW - DAY, NOW],
  );
}

let incidentN = 0;
function incident(db: Database, service: string, status = "open", source = "pagerduty"): void {
  incidentN += 1;
  db.run(
    `INSERT INTO incident_record (id, trigger_item_id, trigger_service, trigger_type, service, title, severity,
       opened_at_ms, status, version, assembled_at_ms, checked_at_ms, record_sha256, cited_services, record_json, markdown)
     VALUES (?, ?, ?, 'incident', ?, 't', 'p1', ?, ?, 1, 1, 1, 'h', '[]', '{}', 'm')`,
    [
      `inc-${String(incidentN)}`,
      `${source}:${String(incidentN)}`,
      source,
      service,
      NOW - DAY,
      status,
    ],
  );
}

function flag(
  db: Database,
  key: string,
  envStates: Record<string, boolean>,
  updatedAt: number,
): void {
  db.run(
    "INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at) VALUES (?, 'launchdarkly', 'feature_flag', ?, ?, ?, ?, ?)",
    [
      `launchdarkly:${key}`,
      key,
      key,
      updatedAt,
      JSON.stringify({
        key,
        env_states: envStates,
        updated_at: updatedAt,
        environments: Object.keys(envStates),
      }),
      NOW,
    ],
  );
}

function synced(db: Database, connector: string): void {
  db.run("INSERT INTO sync_state (connector_id, last_sync_at) VALUES (?, ?)", [connector, NOW]);
}

function setup(configs: ServiceConfig[], projected: ServiceConfig[] = configs) {
  const db = createMemoryIndexDb();
  projectDeclaredServices(db, projected, NOW);
  const run = (input: Parameters<typeof runExcellence>[0] = {}) =>
    runExcellence(input, {
      db,
      serviceConfigs: configs,
      staleAfterDays: 90,
      notify: () => {},
      sessionId: "s",
      now: () => NOW,
    });
  return { db, run };
}

describe("runExcellence", () => {
  test("ranks the top 3 active services by merged PRs + deploys as counts (never deploys per day)", async () => {
    const cs = ["a", "b", "c", "d"].map((id) => cfg(id, [`acme/${id}`]));
    const s = setup(cs);
    for (let i = 0; i < 3; i++) pr(s.db, `pa${String(i)}`, "acme/a", NOW - DAY);
    pr(s.db, "pb", "acme/b", NOW - DAY);
    deploy(s.db, "db1", "b");
    deploy(s.db, "dc1", "c");
    deploy(s.db, "dc2", "c");
    deploy(s.db, "dc3", "c");
    deploy(s.db, "dc4", "c");
    const b = await s.run();
    expect(b.change.ok && b.change.value.top).toEqual(["c", "a", "b"]);
    expect(b.change.ok && b.change.value.rows.find((r) => r.id === "d")?.kind).toBe("quiet");
    expect(b.dora.ok && b.dora.value.map((r) => r.id)).toEqual(["a", "b", "c"].sort());
    expect(b.dora.ok && b.dora.value[0]?.metrics.map((m) => m.name)).toEqual([
      "deployment frequency",
      "lead time",
      "change failure rate",
      "time to restore",
    ]);
  });

  test("a service with no repos is not measurable and never ranked", async () => {
    const s = setup([cfg("bare", []), cfg("a", ["acme/a"])]);
    pr(s.db, "pa", "acme/a", NOW - DAY);
    const b = await s.run();
    expect(b.change.ok && b.change.value.rows.find((r) => r.id === "bare")).toEqual({
      id: "bare",
      kind: "not_measurable",
      gaps: ["no_repos"],
    });
    expect(b.change.ok && b.change.value.top).toEqual(["a"]);
  });

  test("--service limits every lane; --team filters by owner", async () => {
    const s = setup([cfg("pay", ["acme/pay"]), cfg("web", ["acme/web"])]);
    recordRepoFiles(s.db, "github:acme/pay", [
      {
        path: "CODEOWNERS",
        status: "found",
        content: "* @acme/payments",
        sizeBytes: 16,
        detail: null,
        fetchedAt: NOW,
      },
    ]);
    const one = await s.run({ service: "pay" });
    expect(one.services.map((v) => v.id)).toEqual(["pay"]);
    expect(one.dora.ok && one.dora.value.map((r) => r.id)).toEqual(["pay"]);
    const team = await s.run({ team: "@acme/payments" });
    expect(team.services.map((v) => v.id)).toEqual(["pay"]);
  });

  test("incidents: no data at all, no bindings, a count, and the 200+ cap", async () => {
    const s = setup([
      cfg("pay", ["acme/pay"], { pagerdutyServices: ["P1"] }),
      cfg("web", ["acme/web"]),
    ]);
    // Never synced: the source is named, never hidden behind "no incident data".
    const none = await s.run();
    expect(none.incidents.ok && none.incidents.value).toEqual([
      { id: "pay", kind: "unsynced", sources: ["pagerduty"] },
      { id: "web", kind: "no_bindings" },
    ]);
    // Synced, but the incident engine has assembled no record yet: no data, never 0 open.
    synced(s.db, "pagerduty");
    const empty = await s.run();
    expect(empty.incidents.ok && empty.incidents.value[0]).toEqual({
      id: "pay",
      kind: "no_data",
      unsynced: [],
    });
    for (let i = 0; i < 200; i++) incident(s.db, "pay");
    let b = await s.run();
    expect(b.incidents.ok && b.incidents.value).toEqual([
      { id: "pay", kind: "count", open: 200, capped: false, unknown: 0, unsynced: [] },
      { id: "web", kind: "no_bindings" },
    ]);
    incident(s.db, "pay");
    b = await s.run();
    expect(b.incidents.ok && b.incidents.value[0]).toEqual({
      id: "pay",
      kind: "count",
      open: 200,
      capped: true,
      unknown: 0,
      unsynced: [],
    });
  });

  test("flags: unbound, a never-synced provider, and a stale flag", async () => {
    const unbound = setup([cfg("pay", ["acme/pay"])]);
    expect((await unbound.run()).flags).toEqual({ ok: true, value: { kind: "unbound" } });
    const binding = { service: "launchdarkly" as const, project: "web", flag: null };
    const s = setup([cfg("pay", ["acme/pay"], { featureFlags: [binding] })]);
    expect((await s.run()).flags).toEqual({ ok: false, reason: "launchdarkly not synced" });
    flag(s.db, "web:old", { prod: true, staging: true }, NOW - 200 * DAY);
    const b = await s.run();
    expect(b.flags.ok && b.flags.value).toMatchObject({
      kind: "counts",
      stale: 1,
      staleKeys: ["launchdarkly:web:old"],
    });
  });

  test("a lane that throws reports its reason while the others render", async () => {
    const s = setup([cfg("pay", ["acme/pay"], { pagerdutyServices: ["P1"] })]);
    incident(s.db, "pay");
    s.db.run("DROP TABLE deployment_items");
    const b = await s.run();
    expect(b.change.ok).toBe(false);
    expect(b.dora).toEqual({ ok: false, reason: "no recent-change ranking" });
    expect(b.incidents.ok).toBe(true);
  });

  test("the scope is the live config: a just-declared service is in scope, a removed one is gone", async () => {
    const s = setup([cfg("pay", ["acme/pay"])], [cfg("old", ["acme/old"])]);
    const b = await s.run();
    expect(b.services).toEqual([{ id: "pay", declared: true, owners: [] }]);
    expect(b.change.ok && b.change.value.rows.map((r) => r.id)).toEqual(["pay"]);
    expect((await s.run({ service: "pay" })).services.map((v) => v.id)).toEqual(["pay"]);
  });

  test("a measured count keeps its gap, and ties rank by id", async () => {
    const s = setup([cfg("b", ["acme/b"]), cfg("a", ["acme/a"])]);
    pr(s.db, "p1", "acme/a", NOW - DAY);
    pr(s.db, "p2", "acme/b", NOW - DAY);
    const b = await s.run();
    expect(b.change.ok && b.change.value.top).toEqual(["a", "b"]);
    const row = b.change.ok ? b.change.value.rows.find((r) => r.id === "a") : undefined;
    expect(row).toMatchObject({
      kind: "active",
      prs: 1,
      deploys: 0,
      deployGap: "no_deployment_data",
    });
  });

  test("incidents: records of unknown status are counted beside the open ones, never as 0", async () => {
    const s = setup([cfg("pay", ["acme/pay"], { pagerdutyServices: ["P1"] })]);
    synced(s.db, "pagerduty");
    incident(s.db, "pay", "unknown");
    incident(s.db, "pay", "unknown");
    incident(s.db, "pay", "closed");
    const b = await s.run();
    expect(b.incidents.ok && b.incidents.value).toEqual([
      { id: "pay", kind: "count", open: 0, capped: false, unknown: 2, unsynced: [] },
    ]);
  });

  test("incidents: no records yet still names a bound source that never synced", async () => {
    const s = setup([
      cfg("pay", ["acme/pay"], { pagerdutyServices: ["P1"], sentryProjects: ["pay"] }),
    ]);
    synced(s.db, "sentry");
    const b = await s.run();
    expect(b.incidents.ok && b.incidents.value).toEqual([
      { id: "pay", kind: "no_data", unsynced: ["pagerduty"] },
    ]);
  });

  test("incidents: a bound source never synced is not a count of 0", async () => {
    const s = setup([
      cfg("pay", ["acme/pay"], { pagerdutyServices: ["P1"] }),
      cfg("web", ["acme/web"], { sentryProjects: ["web"] }),
    ]);
    synced(s.db, "sentry");
    incident(s.db, "web", "open", "sentry");
    const b = await s.run();
    expect(b.incidents.ok && b.incidents.value).toEqual([
      { id: "pay", kind: "unsynced", sources: ["pagerduty"] },
      { id: "web", kind: "count", open: 1, capped: false, unknown: 0, unsynced: [] },
    ]);
  });

  test("incidents: a connected but never-synced half of a shared source is named beside the count", async () => {
    const s = setup([cfg("pay", ["acme/pay"], { dataModels: ["warehouse.orders"] })]);
    synced(s.db, "montecarlo");
    // Bigeye is connected (a sync_state row) but has never completed a sync.
    s.db.run("INSERT INTO sync_state (connector_id) VALUES (?)", ["bigeye"]);
    incident(s.db, "pay", "open", "montecarlo");
    const b = await s.run();
    expect(b.incidents.ok && b.incidents.value).toEqual([
      { id: "pay", kind: "count", open: 1, capped: false, unknown: 0, unsynced: ["bigeye"] },
    ]);
  });

  test("incidents: records from an unsynced source are not counted", async () => {
    const s = setup([
      cfg("pay", ["acme/pay"], { pagerdutyServices: ["P1"], sentryProjects: ["pay"] }),
    ]);
    synced(s.db, "sentry");
    incident(s.db, "pay", "open", "pagerduty");
    incident(s.db, "pay", "open", "sentry");
    const b = await s.run();
    expect(b.incidents.ok && b.incidents.value).toEqual([
      { id: "pay", kind: "count", open: 1, capped: false, unknown: 0, unsynced: ["pagerduty"] },
    ]);
  });

  test("flags: one binding that matches no flag is named, even when its provider has rows", async () => {
    const s = setup([
      cfg("pay", ["acme/pay"], {
        featureFlags: [
          { service: "launchdarkly" as const, project: "web", flag: null },
          { service: "launchdarkly" as const, project: "app", flag: "checkout" },
        ],
      }),
    ]);
    synced(s.db, "launchdarkly");
    flag(s.db, "web:old", { prod: true }, NOW - 200 * DAY);
    const b = await s.run();
    expect(b.flags.ok && b.flags.value).toMatchObject({
      kind: "counts",
      emptyBindings: ["pay: launchdarkly:app:checkout matches no indexed flag"],
    });
  });

  test("flags: a synced provider whose binding matched no rows is named", async () => {
    const s = setup([
      cfg("pay", ["acme/pay"], {
        featureFlags: [
          { service: "launchdarkly" as const, project: "web", flag: null },
          { service: "statsig" as const, project: "nope", flag: null },
        ],
      }),
    ]);
    synced(s.db, "statsig");
    flag(s.db, "web:old", { prod: true }, NOW - 200 * DAY);
    const b = await s.run();
    expect(b.flags.ok && b.flags.value).toMatchObject({
      kind: "counts",
      zeroRows: ["statsig"],
      unsynced: [],
    });
  });

  test("a team owning nothing: no services, and the lanes say declared only", async () => {
    const s = setup([cfg("pay", ["acme/pay"])]);
    const b = await s.run({ team: "nobody" });
    expect(b.services).toEqual([]);
    expect(b.change).toEqual({
      ok: false,
      reason: "declared services only: no declared service is in scope",
    });
  });
});
