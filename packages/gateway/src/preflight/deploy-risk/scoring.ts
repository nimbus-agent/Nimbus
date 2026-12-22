/** The risk model: its types, the score each factor's findings carry, and how a factor is stated. */

import type { Database } from "bun:sqlite";
import type { NimbusPreflightRiskToml, RiskFailAt } from "../../config/preflight-risk-toml.ts";
import type { ServiceConfig } from "../../metrics/dora-config.ts";

/**
 * The advisory deploy-risk block of the deploy preflight (Phase 17, "Deploy-risk advisor").
 *
 * Deterministic and EXPLAINABLE: four factors, each computed from the local index only and reported with
 * its evidence. No model, no network, no connector call, no write. It is ADVISORY by construction: it
 * never changes the preflight's verdict unless the owner set `[preflight.risk] fail_at`.
 *
 * The rule that matters most: a factor whose data is missing is `unknown`, never `low`. "Nobody is on
 * call" and "no incident is open" are claims about the world; an empty index is not evidence for them.
 */
export type RiskLevel = "low" | "elevated" | "high";
export type RiskResultLevel = RiskLevel | "unknown";
export type RiskFactorId = "system_state" | "change_velocity" | "oncall_coverage" | "time_of_week";

export type RiskFactor = {
  readonly id: RiskFactorId;
  readonly level: RiskResultLevel;
  readonly evidence: string;
  /** False when the index could not answer; the level is then `unknown` and never counts toward the maximum. */
  readonly known: boolean;
};

export type DeployRisk = {
  readonly level: RiskResultLevel;
  readonly why: string;
  readonly factors: readonly RiskFactor[];
  /** Always true: the block is a warning to read, not a decision. */
  readonly advisory: true;
  /** `[preflight.risk] fail_at`, or null when the risk can never change the verdict. */
  readonly fail_at: RiskFailAt | null;
  /** True only when `fail_at` was reached AND the existing checks had said `ok`. */
  readonly verdict_escalated: boolean;
};

/**
 * THE scoring table: every level a factor can take, in one place, so the mapping is reviewable. The
 * overall level is the maximum over the KNOWN factors (`unknown` when none is known), and no row here
 * can produce `unknown`: that comes only from missing data.
 */
export const RISK_SCORING = {
  // ---- system_state: open incidents and alerts, and the last deploy ----
  /** An open (triggered or acknowledged) PagerDuty incident of P1 severity (or a configured P1 alias) on THIS service. */
  open_p1_incident_own: { factor: "system_state", level: "high" },
  /** Any other open incident on this service: the system is already degraded. */
  open_incident_own: { factor: "system_state", level: "elevated" },
  /** Any open incident on a service this one `depends_on`: a change lands on a degraded dependency. */
  open_incident_dependency: { factor: "system_state", level: "elevated" },
  /** An open JSM alert (P1 or P2) bound to this service or a dependency. Lower priorities are listed but not scored. */
  open_alert_p1_p2: { factor: "system_state", level: "elevated" },
  /**
   * An OPEN incident record (Phase 10 IC3) from Sentry, Monte Carlo or Bigeye whose service is this one or a
   * dependency (Phase 10 IC8). PagerDuty and JSM are read from their items above, so they are not counted twice.
   */
  open_record_other_source: { factor: "system_state", level: "elevated" },
  /** The latest deployment of this service in a deploy environment failed within the last 24 hours. */
  recent_failed_deploy: { factor: "system_state", level: "elevated" },
  /** Incident and alert sources are bound and fresh, and none of the above holds. */
  system_clear: { factor: "system_state", level: "low" },
  // ---- change_velocity: successful deploys against the service's own baseline ----
  /** At least 4 deploys in 24 hours AND at least 4x the baseline daily rate (baseline floored at 0.5 a day). */
  velocity_burst_high: { factor: "change_velocity", level: "high" },
  /** At least 2 deploys in 24 hours and 2x the baseline, or at least 6 in 7 days and 2x the baseline week. */
  velocity_burst_elevated: { factor: "change_velocity", level: "elevated" },
  /** Within the service's own pattern. */
  velocity_normal: { factor: "change_velocity", level: "low" },
  // ---- oncall_coverage ----
  /** Fresh shift data for the service's PagerDuty services shows nobody currently on call. */
  oncall_uncovered: { factor: "oncall_coverage", level: "elevated" },
  /** At least one person is on call now. */
  oncall_covered: { factor: "oncall_coverage", level: "low" },
  // ---- time_of_week ----
  /** The service-local time falls on a quiet day or inside a quiet window. */
  time_quiet: { factor: "time_of_week", level: "elevated" },
  /** Outside every quiet day and window. */
  time_normal: { factor: "time_of_week", level: "low" },
} as const satisfies Record<string, { factor: RiskFactorId; level: RiskLevel }>;

export type ScoringRow = keyof typeof RISK_SCORING;

export const DAY_MS = 86_400_000;
export const LEVEL_RANK: Record<RiskLevel, number> = { low: 0, elevated: 1, high: 2 };

export function known(id: RiskFactorId, row: ScoringRow, evidence: string): RiskFactor {
  return { id, level: RISK_SCORING[row].level, evidence, known: true };
}

export function unknown(id: RiskFactorId, evidence: string): RiskFactor {
  return { id, level: "unknown", evidence, known: false };
}

export function plural(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? "" : "s"}`;
}

export type RiskInputs = {
  readonly db: Database;
  readonly cfg: ServiceConfig;
  /** Every configured service, for `depends_on` and binding resolution. */
  readonly configs: ReadonlyMap<string, ServiceConfig>;
  readonly riskConfig: NimbusPreflightRiskToml;
  readonly nowMs: number;
};
