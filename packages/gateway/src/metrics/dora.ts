import type { Database } from "bun:sqlite";
import { unevaluableCiServices } from "./ci-evaluability.ts";
import { selectAnnotatedDeploys, selectDeploys } from "./dora/deploys.ts";
import { changeFailureRate, mttr } from "./dora/incident-metrics.ts";
import { leadTimeForChanges } from "./dora/lead-time.ts";
import type { DoraMetricsResult, DoraMetricValue } from "./dora/types.ts";
import { gapOrNull, noCiDeploysGap } from "./dora/values.ts";
import type { ServiceConfig } from "./dora-config.ts";

export { repoLikeMatchesUrn } from "./dora/deploys.ts";
export { changeFailureRate, mttr } from "./dora/incident-metrics.ts";
export { ciRunHeadSha, leadTimeForChanges } from "./dora/lead-time.ts";
export type { DoraGap, DoraMetricsResult, DoraMetricValue } from "./dora/types.ts";

export function deploymentFrequency(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number,
): DoraMetricValue {
  if (cfg.repos.length === 0) {
    return { value: null, unit: "deploys_per_day", sample: 0, gap: "no_repos" };
  }
  const annotated = selectAnnotatedDeploys(db, cfg, nowMs, sinceMs);
  const regex = selectDeploys(db, cfg, nowMs, sinceMs);
  if (annotated.length > 0) {
    const mixedSource = regex.length > 0;
    const days = sinceMs / 86_400_000;
    const value = annotated.length / days;
    return gapOrNull({
      value,
      unit: "deploys_per_day",
      sample: annotated.length,
      gap: mixedSource ? "mixed_source" : null,
    });
  }
  const unevaluable = unevaluableCiServices(cfg.repos, "dora_deploys");
  if (regex.length === 0) {
    return {
      value: null,
      unit: "deploys_per_day",
      sample: 0,
      gap: noCiDeploysGap(cfg),
    };
  }
  const days = sinceMs / 86_400_000;
  const value = regex.length / days;
  // Precedence: gapOrNull only fills a null gap, so ci_not_evaluable wins over low_sample. Some
  // bound provider's deploys are invisible, so the count undercounts by an unknown amount; that
  // matters more than the sample being small.
  return gapOrNull({
    value,
    unit: "deploys_per_day",
    sample: regex.length,
    gap: unevaluable.length > 0 ? "ci_not_evaluable" : null,
  });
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
