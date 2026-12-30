/** The sample-size gap rule and the median every DORA metric reports with. */

import type { Database } from "bun:sqlite";
import { azureRepoNote, type RepoParts } from "../../agents/_lib/azure-gaps.ts";
import { unevaluableCiServices } from "../ci-evaluability.ts";
import { distinctCiServiceColumns, type ServiceConfig } from "../dora-config.ts";
import type { Deploy, DoraMetricValue } from "./types.ts";

/** Says beside a value what Azure DevOps could not give for it. */
export function withAzureNote(
  db: Database,
  cfg: ServiceConfig,
  parts: RepoParts,
  metric: DoraMetricValue,
): DoraMetricValue {
  const note = azureRepoNote(db, cfg.repos, parts);
  return note === null ? metric : { ...metric, note };
}

export const LOW_SAMPLE_THRESHOLD = 3;

export function gapOrNull(metric: DoraMetricValue): DoraMetricValue {
  if (metric.value !== null && metric.sample < LOW_SAMPLE_THRESHOLD && metric.gap === null) {
    return { ...metric, gap: "low_sample" };
  }
  return metric;
}

export function medianOfSorted(sorted: readonly number[]): number {
  const n = sorted.length;
  if (n === 0) throw new Error("medianOfSorted: empty array");
  if (n % 2 === 1) {
    const v = sorted[(n - 1) / 2];
    if (v === undefined) throw new Error("medianOfSorted: undefined entry");
    return v;
  }
  const a = sorted[n / 2 - 1];
  const b = sorted[n / 2];
  if (a === undefined || b === undefined) throw new Error("medianOfSorted: undefined entry");
  return Math.floor((a + b) / 2);
}

export const hasAnnotation = (deploys: readonly Deploy[]): boolean =>
  deploys.some((d) => d.source === "annotation");

/** `mixed_source` when both annotated deploys and CI runs nobody annotated are in the count. */
export function sourceGap(deploys: readonly Deploy[]): "mixed_source" | null {
  return hasAnnotation(deploys) && deploys.some((d) => d.source === "ci") ? "mixed_source" : null;
}

/**
 * The gap for "found no CI deploys": `ci_not_evaluable` when EVERY bound CI provider is one the
 * index cannot judge (the absence may just be blindness), else `no_deployment_data`.
 */
export function noCiDeploysGap(cfg: ServiceConfig): "ci_not_evaluable" | "no_deployment_data" {
  const unevaluable = unevaluableCiServices(cfg.repos, "dora_deploys");
  return unevaluable.length > 0 && unevaluable.length === distinctCiServiceColumns(cfg.repos).length
    ? "ci_not_evaluable"
    : "no_deployment_data";
}
