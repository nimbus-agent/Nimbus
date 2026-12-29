import { describe, expect, test } from "bun:test";
import type { NimbusPreflightRiskToml } from "../config/preflight-risk-toml.ts";
import { EMPTY_NIMBUS_VAULT, syncTestContext } from "../connectors/connector-sync-test-helpers.ts";
import { mapJsmAlertToItem } from "../connectors/jsm-alert-mapping.ts";
import { syncPagerdutyIncidentItems } from "../connectors/pagerduty-sync.ts";
import {
  combineRisk,
  computeDeployRisk,
  RISK_INDEX_FRESH_MS,
  RISK_SCORING,
  type RiskFactor,
  reachesFailAt,
  systemStateFactor,
} from "./deploy-risk.ts";
import { computeDeployPreflight } from "./preflight.ts";
import {
  cfgOf,
  HOUR,
  NOW,
  setupDeployRiskTests,
  shift,
  UTC_CONFIG,
} from "./testing/deploy-risk.test-helpers.ts";

const own = setupDeployRiskTests();
const { inputs, deploy, seedBaseline, seedShifts } = own;

function pdIncident(
  id: string,
  status: string,
  priority: string | null,
  serviceId = "PD1",
): Record<string, unknown> {
  return {
    id,
    title: `Incident ${id}`,
    status,
    urgency: "high",
    created_at: new Date(NOW - 2 * HOUR).toISOString(),
    updated_at: new Date(NOW - HOUR).toISOString(),
    last_status_change_at: new Date(NOW - HOUR).toISOString(),
    service: { id: serviceId },
    ...(priority === null ? {} : { priority: { name: priority } }),
  };
}

function seedIncident(raw: Record<string, unknown>): void {
  const ctx = syncTestContext(own.db, EMPTY_NIMBUS_VAULT, "pagerduty");
  syncPagerdutyIncidentItems(ctx, [raw], "", NOW, new Map());
}

function seedSync(connectorId: string, lastSyncAt: number): void {
  own.db.run("INSERT INTO sync_state (connector_id, last_sync_at) VALUES (?, ?)", [
    connectorId,
    lastSyncAt,
  ]);
}

function seedAlert(id: string, priority: string, tags: string[]): void {
  const row = mapJsmAlertToItem(
    {
      id,
      message: `Alert ${id}`,
      status: "open",
      priority,
      tags,
      createdAt: new Date(NOW - 2 * HOUR).toISOString(),
      updatedAt: new Date(NOW - HOUR).toISOString(),
    },
    { syncedAt: NOW },
  );
  if (row === null) throw new Error("alert fixture did not map");
  syncTestContext(own.db, EMPTY_NIMBUS_VAULT, "jira").upsertItem(row);
}

// ---------------------------------------------------------------------------
describe("system_state", () => {
  test("no bound and fresh source and no failed deploy is unknown", () => {
    const f = systemStateFactor(inputs({ cfg: cfgOf({ pagerdutyServices: [] }) }));
    expect(f).toMatchObject({ id: "system_state", level: "unknown", known: false });
  });

  test("a bound PagerDuty with no sync record is unknown, not clear", () => {
    expect(systemStateFactor(inputs()).level).toBe("unknown");
  });

  test("a stale PagerDuty index is unknown", () => {
    seedSync("pagerduty", NOW - RISK_INDEX_FRESH_MS - 60_000);
    expect(systemStateFactor(inputs()).level).toBe("unknown");
  });

  test("a fresh index with nothing open is low and says what was checked", () => {
    seedSync("pagerduty", NOW - HOUR);
    seedIncident(pdIncident("RES1", "resolved", "P1"));
    const f = systemStateFactor(inputs());
    expect(f).toMatchObject({ level: "low", known: true });
    expect(f.evidence).toContain("checked incidents");
    expect(f.evidence).toContain("alert source not bound");
  });

  test("an open P1 incident on the service is high", () => {
    seedSync("pagerduty", NOW - HOUR);
    seedIncident(pdIncident("INC1", "triggered", "P1"));
    const f = systemStateFactor(inputs());
    expect(f).toMatchObject({ level: "high", known: true });
    expect(f.evidence).toContain("INC1");
  });

  test("a configured P1 alias counts as P1", () => {
    seedSync("pagerduty", NOW - HOUR);
    seedIncident(pdIncident("INC2", "acknowledged", "SEV1"));
    expect(systemStateFactor(inputs({ cfg: cfgOf({ severityP1Aliases: ["sev1"] }) })).level).toBe(
      "high",
    );
  });

  test("a lower-severity open incident on the service is elevated", () => {
    seedSync("pagerduty", NOW - HOUR);
    seedIncident(pdIncident("INC3", "triggered", "P3"));
    expect(systemStateFactor(inputs()).level).toBe("elevated");
  });

  test("an open incident on a depends_on service is elevated, even at P1", () => {
    seedSync("pagerduty", NOW - HOUR);
    seedIncident(pdIncident("DEP1", "triggered", "P1", "PD2"));
    const dep = cfgOf({ serviceId: "dep", pagerdutyServices: ["PD2"], repos: [] });
    const cfg = cfgOf({ pagerdutyServices: [], dependsOn: ["dep", "ghost"] });
    const f = systemStateFactor(
      inputs({
        cfg,
        configs: new Map([
          ["svc", cfg],
          ["dep", dep],
        ]),
      }),
    );
    expect(f).toMatchObject({ level: "elevated", known: true });
    expect(f.evidence).toContain("DEP1");
    expect(f.evidence).toContain("dep");
  });

  test("an open Sentry, Monte Carlo, Bigeye or Prometheus incident record on the service or a dependency is elevated (IC8)", () => {
    const rec = (id: string, src: string, service: string | null, status = "open"): void => {
      own.db.run(
        `INSERT INTO incident_record (id, trigger_item_id, trigger_service, trigger_type, service, title, status, version,
           assembled_at_ms, checked_at_ms, record_sha256, cited_services, record_json, markdown, opened_at_ms)
         VALUES (?, ?, ?, 'x', ?, 't', ?, 1, 1, 1, 'h', '[]', '{}', '', ?)`,
        [id, `item:${id}`, src, service, status, NOW - HOUR],
      );
    };
    rec("inc_s", "sentry", "svc");
    rec("inc_m", "montecarlo", "dep");
    rec("inc_p", "prometheus", "svc");
    rec("inc_jira", "jira", "svc");
    rec("inc_closed", "bigeye", "svc", "closed");
    rec("inc_pd", "pagerduty", "svc");
    rec("inc_other", "sentry", "elsewhere");
    rec("inc_unbound", "sentry", null);
    const dep = cfgOf({ serviceId: "dep", pagerdutyServices: [], repos: [] });
    const cfg = cfgOf({ pagerdutyServices: [], dependsOn: ["dep"] });
    const f = systemStateFactor(
      inputs({
        cfg,
        configs: new Map([
          ["svc", cfg],
          ["dep", dep],
        ]),
      }),
    );
    expect(f).toMatchObject({ level: "elevated", known: true });
    expect(f.evidence).toContain("open sentry incident record inc_s on svc");
    expect(f.evidence).toContain("open montecarlo incident record inc_m on dep");
    expect(f.evidence).toContain("open prometheus incident record inc_p on svc");
    for (const id of ["inc_closed", "inc_pd", "inc_jira", "inc_other", "inc_unbound"])
      expect(f.evidence).not.toContain(id);
  });

  test("an unconfigured dependency is named as not checked", () => {
    seedSync("pagerduty", NOW - HOUR);
    const f = systemStateFactor(inputs({ cfg: cfgOf({ dependsOn: ["ghost"] }) }));
    expect(f.level).toBe("low");
    expect(f.evidence).toContain("ghost has no configuration");
  });

  test("an incident on an unrelated PagerDuty service is not this service's", () => {
    seedSync("pagerduty", NOW - HOUR);
    seedIncident(pdIncident("OTHER", "triggered", "P1", "PD9"));
    expect(systemStateFactor(inputs()).level).toBe("low");
  });

  test("an open P2 alert bound by tag is elevated; a P4 alert is listed but not scored", () => {
    seedSync("jira", NOW - HOUR);
    const cfg = cfgOf({ pagerdutyServices: [], jsmAlertTags: ["Payments"] });
    seedAlert("A4", "P4", ["payments"]);
    const quiet = systemStateFactor(inputs({ cfg }));
    expect(quiet).toMatchObject({ level: "low", known: true });
    expect(quiet.evidence).toContain("1 lower-priority alert open, not scored");
    seedAlert("A2", "P2", ["payments"]);
    const loud = systemStateFactor(inputs({ cfg }));
    expect(loud.level).toBe("elevated");
    expect(loud.evidence).toContain("A2");
  });

  test("a failed latest deployment in the last 24h is elevated even with no incident source", () => {
    deploy("failure", NOW - 3 * HOUR);
    const f = systemStateFactor(inputs({ cfg: cfgOf({ pagerdutyServices: [] }) }));
    expect(f).toMatchObject({ level: "elevated", known: true });
    expect(f.evidence).toContain("failed 3h ago");
  });

  test("a failure followed by a success, or an old failure, is not flagged", () => {
    const cfg = cfgOf({ pagerdutyServices: [] });
    deploy("failure", NOW - 5 * HOUR);
    deploy("success", NOW - 4 * HOUR);
    expect(systemStateFactor(inputs({ cfg })).level).toBe("unknown");
    own.db.run("DELETE FROM deployment_items");
    deploy("failure", NOW - 30 * HOUR);
    expect(systemStateFactor(inputs({ cfg })).level).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
describe("combination", () => {
  const f = (level: RiskFactor["level"], known = level !== "unknown"): RiskFactor => ({
    id: "system_state",
    level,
    evidence: "e",
    known,
  });

  test("all unknown is unknown, never low", () => {
    expect(combineRisk([f("unknown"), f("unknown")])).toBe("unknown");
    expect(combineRisk([])).toBe("unknown");
  });

  test("the maximum of the known factors wins", () => {
    expect(combineRisk([f("low"), f("unknown")])).toBe("low");
    expect(combineRisk([f("low"), f("elevated")])).toBe("elevated");
    expect(combineRisk([f("elevated"), f("high"), f("low")])).toBe("high");
  });

  test("a factor flagged unknown never counts, whatever level it carries", () => {
    expect(combineRisk([{ ...f("high"), known: false }, f("low")])).toBe("low");
  });

  test("fail_at is reached only by a known level at or above it", () => {
    expect(reachesFailAt("high", null)).toBe(false);
    expect(reachesFailAt("unknown", "elevated")).toBe(false);
    expect(reachesFailAt("low", "elevated")).toBe(false);
    expect(reachesFailAt("elevated", "elevated")).toBe(true);
    expect(reachesFailAt("elevated", "high")).toBe(false);
    expect(reachesFailAt("high", "high")).toBe(true);
  });

  test("the scoring table maps every row to a level and a factor, and none to unknown", () => {
    for (const [, row] of Object.entries(RISK_SCORING)) {
      expect(["low", "elevated", "high"]).toContain(row.level);
    }
    expect(RISK_SCORING.open_p1_incident_own.level).toBe("high");
    expect(RISK_SCORING.time_quiet.level).toBe("elevated");
  });

  test("an empty index gives unknown for the three data factors and a known time factor", () => {
    const risk = computeDeployRisk(inputs({ cfg: cfgOf({ pagerdutyServices: [] }) }), "ok");
    expect(risk.factors.map((x) => [x.id, x.known])).toEqual([
      ["system_state", false],
      ["change_velocity", false],
      ["oncall_coverage", false],
      ["time_of_week", true],
    ]);
    expect(risk.level).toBe("low");
    expect(risk.why).toContain("Not evaluated: system_state, change_velocity, oncall_coverage");
    expect(risk.advisory).toBe(true);
  });

  test("with every factor unknown the answer is unknown and the why says so", () => {
    const broken: NimbusPreflightRiskToml = { ...UTC_CONFIG, tz: "Not/AZone" };
    const risk = computeDeployRisk(
      inputs({ cfg: cfgOf({ pagerdutyServices: [] }), risk: broken }),
      "ok",
    );
    expect(risk.level).toBe("unknown");
    expect(risk.why).toContain("unknown (not low)");
  });

  test("a high factor makes the whole block high and names its driver", () => {
    seedSync("pagerduty", NOW - HOUR);
    seedIncident(pdIncident("INC1", "triggered", "P1"));
    const risk = computeDeployRisk(inputs(), "ok");
    expect(risk.level).toBe("high");
    expect(risk.why).toContain("High risk, driven by system_state");
  });

  test("an all-low block says every evaluated factor is normal", () => {
    seedSync("pagerduty", NOW - HOUR);
    seedShifts([shift()]);
    seedBaseline();
    deploy("success", NOW - 3 * HOUR);
    const risk = computeDeployRisk(inputs(), "ok");
    expect(risk.level).toBe("low");
    expect(risk.why).toContain("Low risk");
  });
});

// ---------------------------------------------------------------------------
describe("computeDeployPreflight: the risk block is additive and advisory", () => {
  const SATURDAY = Date.UTC(2026, 10, 21, 12, 0, 0);

  function run(riskConfig: NimbusPreflightRiskToml | undefined, nowMs = SATURDAY, cfg = cfgOf()) {
    return computeDeployPreflight(
      own.db,
      cfg,
      "main",
      nowMs,
      10,
      riskConfig === undefined
        ? undefined
        : { configs: new Map([[cfg.serviceId, cfg]]), riskConfig },
    );
  }

  test("without risk options the result has no risk member at all", () => {
    const out = run(undefined);
    expect("risk" in out).toBe(false);
    expect(out.verdict).toBe("ok");
  });

  test("by default a high-risk moment leaves the verdict exactly as the checks said", () => {
    const out = run({ ...UTC_CONFIG });
    expect(out.verdict).toBe("ok");
    expect(out.risk?.level).toBe("elevated");
    expect(out.risk?.fail_at).toBeNull();
    expect(out.risk?.verdict_escalated).toBe(false);
  });

  test("fail_at turns an ok verdict into warn only when the level reaches it", () => {
    expect(run({ ...UTC_CONFIG, failAt: "elevated" })).toMatchObject({
      verdict: "warn",
      risk: { verdict_escalated: true, fail_at: "elevated" },
    });
    expect(run({ ...UTC_CONFIG, failAt: "high" })).toMatchObject({
      verdict: "ok",
      risk: { verdict_escalated: false },
    });
  });

  test("an unknown risk never fails, even with fail_at set", () => {
    const out = run(
      { ...UTC_CONFIG, tz: "Not/AZone", failAt: "elevated" },
      SATURDAY,
      cfgOf({ pagerdutyServices: [] }),
    );
    expect(out.risk?.level).toBe("unknown");
    expect(out.verdict).toBe("ok");
  });

  test("a verdict the checks already made warn is not reported as escalated", () => {
    seedSync("pagerduty", NOW - HOUR);
    seedIncident(pdIncident("INC1", "triggered", "P1"));
    const out = run({ ...UTC_CONFIG, failAt: "high" }, NOW);
    expect(out.verdict).toBe("warn");
    expect(out.checks.active_p1_incidents.count).toBe(1);
    expect(out.risk?.verdict_escalated).toBe(false);
  });

  test("the envelope is still readable by a consumer that ignores risk", () => {
    const out = run({ ...UTC_CONFIG });
    const wire = JSON.parse(JSON.stringify(out)) as Record<string, unknown>;
    const { risk: _ignored, ...legacy } = wire;
    expect(Object.keys(legacy).sort()).toEqual(
      ["checks", "computed_at", "service", "target_ref", "verdict"].sort(),
    );
    expect(legacy["verdict"]).toBe("ok");
  });
});
