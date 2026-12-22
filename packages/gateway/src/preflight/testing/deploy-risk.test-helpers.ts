import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import {
  DEFAULT_PREFLIGHT_RISK_CONFIG,
  type NimbusPreflightRiskToml,
} from "../../config/preflight-risk-toml.ts";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "../../connectors/connector-sync-test-helpers.ts";
import type { OncallShiftInput } from "../../connectors/oncall-shift-items.ts";
import { upsertOncallShift } from "../../connectors/oncall-shift-items.ts";
import { annotateDeployment } from "../../deployment/annotate.ts";
import { NO_INCIDENT_BINDINGS, type ServiceConfig } from "../../metrics/dora-config.ts";
import type { RiskInputs } from "../deploy-risk.ts";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** Wednesday 2026-11-18 10:00 UTC. */
export const NOW = Date.UTC(2026, 10, 18, 10, 0, 0);

export function cfgOf(over: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    serviceId: "svc",
    repos: [{ provider: "github", providerId: "org/repo" }],
    pagerdutyServices: ["PD1"],
    deployWorkflowPattern: /^Deploy/,
    incidentWindowMinutes: 60,
    excludePrLabels: [],
    deployEnvironments: ["prod"],
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
    ...over,
  };
}

export const UTC_CONFIG: NimbusPreflightRiskToml = { ...DEFAULT_PREFLIGHT_RISK_CONFIG, tz: "UTC" };

export function shift(over: Partial<OncallShiftInput> = {}): OncallShiftInput {
  return {
    source: "pagerduty",
    userId: "U1",
    userName: "Alice",
    userEmail: null,
    policyId: "EP1",
    policyName: "policy",
    level: 1,
    scheduleId: "S1",
    scheduleName: "primary",
    startMs: NOW - HOUR,
    endMs: NOW + HOUR,
    serviceIds: ["PD1"],
    serviceNames: ["svc"],
    serviceMapComplete: true,
    isMe: false,
    url: null,
    ...over,
  };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupDeployRiskTests() {
  let db: Database;

  beforeEach(() => {
    db = createMemoryIndexDb();
  });

  afterEach(() => {
    db.close();
  });

  function inputs(
    over: {
      cfg?: ServiceConfig;
      configs?: ReadonlyMap<string, ServiceConfig>;
      risk?: NimbusPreflightRiskToml;
      nowMs?: number;
    } = {},
  ): RiskInputs {
    const cfg = over.cfg ?? cfgOf();
    return {
      db,
      cfg,
      configs: over.configs ?? new Map([[cfg.serviceId, cfg]]),
      riskConfig: over.risk ?? UTC_CONFIG,
      nowMs: over.nowMs ?? NOW,
    };
  }

  let shaSeq = 0;

  function deploy(
    status: "success" | "failure",
    startedAtMs: number,
    service = "svc",
    environment = "prod",
  ): void {
    shaSeq += 1;
    annotateDeployment(
      db,
      {
        service,
        provider: "github-actions",
        environment,
        sha: shaSeq.toString(16).padStart(40, "a"),
        ref: "main",
        status,
        started_at_ms: startedAtMs,
        finished_at_ms: startedAtMs,
      },
      NOW,
      { deployEnvironments: ["prod"] },
    );
  }

  /** 27 successful deploys spread over days 8..34 before NOW: a baseline of about one a day. */
  function seedBaseline(count = 27): void {
    for (let i = 0; i < count; i += 1) deploy("success", NOW - (8 + i) * DAY - HOUR);
  }

  function seedShifts(shifts: OncallShiftInput[], fetchedAt = NOW - 3 * 60_000): void {
    for (const s of shifts) {
      const svc = s.source === "jsm" ? "jira" : "pagerduty";
      upsertOncallShift(syncTestContext(db, EMPTY_NIMBUS_VAULT, svc), s, fetchedAt);
    }
  }

  return {
    get db() {
      return db;
    },
    inputs,
    deploy,
    seedBaseline,
    seedShifts,
  };
}
