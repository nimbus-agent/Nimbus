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

import type { RiskFailAt } from "../config/preflight-risk-toml.ts";
import {
  changeVelocityFactor,
  oncallCoverageFactor,
  timeOfWeekFactor,
} from "./deploy-risk/context-factors.ts";
import {
  type DeployRisk,
  LEVEL_RANK,
  type RiskFactor,
  type RiskInputs,
  type RiskLevel,
  type RiskResultLevel,
} from "./deploy-risk/scoring.ts";
import { systemStateFactor } from "./deploy-risk/system-state.ts";

export {
  changeVelocityFactor,
  oncallCoverageFactor,
  RISK_BASELINE_MIN_SAMPLE,
  timeOfWeekFactor,
} from "./deploy-risk/context-factors.ts";
export {
  type DeployRisk,
  RISK_SCORING,
  type RiskFactor,
  type RiskFactorId,
  type RiskInputs,
  type RiskLevel,
  type RiskResultLevel,
} from "./deploy-risk/scoring.ts";
export { RISK_INDEX_FRESH_MS, systemStateFactor } from "./deploy-risk/system-state.ts";

// ---------------------------------------------------------------------------
// combination
// ---------------------------------------------------------------------------

/** The overall level: the maximum over the known factors, `unknown` when none is known. */
export function combineRisk(factors: readonly RiskFactor[]): RiskResultLevel {
  let level: RiskLevel | null = null;
  for (const f of factors) {
    if (!f.known || f.level === "unknown") continue;
    if (level === null || LEVEL_RANK[f.level] > LEVEL_RANK[level]) level = f.level;
  }
  return level ?? "unknown";
}

function whyLine(level: RiskResultLevel, factors: readonly RiskFactor[]): string {
  if (level === "unknown") {
    return "No factor could be evaluated from the local index, so the risk is unknown (not low).";
  }
  const drivers = factors.filter((f) => f.known && f.level === level);
  const unknownIds = factors.filter((f) => !f.known).map((f) => f.id);
  const tail = unknownIds.length > 0 ? ` Not evaluated: ${unknownIds.join(", ")}.` : "";
  if (level === "low") return `Low risk: every evaluated factor is within its normal range.${tail}`;
  return `${level === "high" ? "High" : "Elevated"} risk, driven by ${drivers.map((f) => f.id).join(", ")}: ${drivers[0]?.evidence ?? ""}.${tail}`;
}

/** Whether `level` reaches the owner's `fail_at`. `unknown` never does. */
export function reachesFailAt(level: RiskResultLevel, failAt: RiskFailAt | null): boolean {
  if (failAt === null || level === "unknown") return false;
  return LEVEL_RANK[level] >= LEVEL_RANK[failAt];
}

export function computeDeployRisk(inputs: RiskInputs, verdictBefore: "ok" | "warn"): DeployRisk {
  const factors = [
    systemStateFactor(inputs),
    changeVelocityFactor(inputs),
    oncallCoverageFactor(inputs),
    timeOfWeekFactor(inputs),
  ];
  const level = combineRisk(factors);
  const failAt = inputs.riskConfig.failAt;
  return {
    level,
    why: whyLine(level, factors),
    factors,
    advisory: true,
    fail_at: failAt,
    verdict_escalated: verdictBefore === "ok" && reachesFailAt(level, failAt),
  };
}
