import type { Database } from "bun:sqlite";
import { unevaluableCiServices } from "./ci-evaluability.ts";
import { selectDeployments } from "./dora/deploys.ts";
import { changeFailureRate, mttr } from "./dora/incident-metrics.ts";
import { leadTimeForChanges } from "./dora/lead-time.ts";
import type { DoraGap, DoraMetricsResult, DoraMetricValue } from "./dora/types.ts";
import {
  gapOrNull,
  hasAnnotation,
  noCiDeploysGap,
  sourceGap,
  withAzureNote,
} from "./dora/values.ts";
import type { ServiceConfig } from "./dora-config.ts";

export { checksPullRequest, ciRunHeadSha, repoLikeMatchesUrn } from "./dora/deploys.ts";
export { changeFailureRate, mttr } from "./dora/incident-metrics.ts";
export { leadTimeForChanges } from "./dora/lead-time.ts";
export type { DoraGap, DoraMetricsResult, DoraMetricValue } from "./dora/types.ts";

function measuredFrequency(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number,
): DoraMetricValue {
  if (cfg.repos.length === 0) {
    return { value: null, unit: "deploys_per_day", sample: 0, gap: "no_repos" };
  }
  const deploys = selectDeployments(db, cfg, nowMs, sinceMs);
  if (deploys.length === 0) {
    return { value: null, unit: "deploys_per_day", sample: 0, gap: noCiDeploysGap(cfg) };
  }
  const successful = deploys.filter((d) => d.outcome === "success").length;
  return gapOrNull({
    value: successful / (sinceMs / 86_400_000),
    unit: "deploys_per_day",
    sample: successful,
    gap: hasAnnotation(deploys) ? sourceGap(deploys) : ciOnlyGap(cfg),
  });
}

export function deploymentFrequency(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number,
): DoraMetricValue {
  const measured = measuredFrequency(db, cfg, nowMs, sinceMs);
  return withAzureNote(db, cfg, { pullRequests: false, builds: true }, measured);
}

/**
 * Precedence: gapOrNull only fills a null gap, so ci_not_evaluable wins over low_sample. Some bound provider's
 * deploys are invisible, so the count undercounts by an unknown amount; that matters more than a small sample.
 */
function ciOnlyGap(cfg: ServiceConfig): DoraGap {
  return unevaluableCiServices(cfg.repos, "dora_deploys").length > 0 ? "ci_not_evaluable" : null;
}

export function computeDoraMetrics(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number,
): DoraMetricsResult {
  return {
    service: cfg.serviceId,
    since_ms: sinceMs,
    computed_at: new Date(nowMs).toISOString(),
    metrics: {
      deployment_frequency: deploymentFrequency(db, cfg, nowMs, sinceMs),
      lead_time_for_changes: leadTimeForChanges(db, cfg, nowMs, sinceMs),
      change_failure_rate: changeFailureRate(db, cfg, nowMs, sinceMs),
      mttr: mttr(db, cfg, nowMs, sinceMs),
    },
  };
}
