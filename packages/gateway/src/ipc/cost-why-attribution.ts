// Phase 8 S4a: the `cost why <target>` attribution block. It takes `cost-why-rpc`'s already-selected lines, so the
// target's BigQuery presence and projects match what `compareCost` counted: the target's BigQuery lines in the
// CURRENT range (never the previous period) name the GCP projects whose query jobs are attributed. The jobs lines
// are read on their own (they never reach a cost view; `ATTRIBUTION_SOURCES`). Every line is text the CLI prints.
import type { Database } from "bun:sqlite";

import type { NimbusCostBigqueryConfig } from "../config/cost-bigquery-toml.ts";
import { BIGQUERY_JOBS_SOURCE } from "../finops/bigquery-jobs-lines.ts";
import type { CostLine } from "../finops/cost-line.ts";
import { readCostLines } from "../finops/cost-line-store.ts";
import { allocate, type CostRule } from "../finops/cost-rules.ts";
import { COST_SYNC_CURSOR_PREFIXES, decodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import type { CostWindow } from "../finops/cost-views.ts";
import { type CostTarget, matchesTarget } from "../finops/cost-why.ts";
import { attributionText, warehouseAttribution } from "../finops/warehouse-attribution.ts";
import { loadSchedulerState } from "../sync/scheduler-store.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";

export interface CostWhyAttributionInput {
  readonly lines: readonly CostLine[];
  readonly rules: readonly CostRule[];
  readonly target: CostTarget;
  readonly range: CostWindow;
  readonly bigquery: NimbusCostBigqueryConfig;
}

const NOT_CONFIGURED =
  "Gap: this BigQuery cost is not attributed; set [cost.bigquery] projects to read which dbt model, Airflow task or user ran its queries";

/** The attribution lines for the target; empty when it has no BigQuery cost in the range. */
export function costWhyAttribution(db: Database, input: CostWhyAttributionInput): string[] {
  const inRange = (l: CostLine): boolean =>
    l.chargeDay >= input.range.fromDay && l.chargeDay <= input.range.toDay;
  const billed = input.lines.filter(
    (l) =>
      l.provider === "gcp" &&
      l.serviceName === "BigQuery" &&
      inRange(l) &&
      matchesTarget(allocate(l, input.rules), input.target),
  );
  if (billed.length === 0) return [];
  const configured = input.bigquery.projects;
  if (configured.length === 0) return [NOT_CONFIGURED];
  const named = [
    ...new Set(billed.flatMap((l) => (l.subAccountId === null ? [] : [l.subAccountId]))),
  ].sort(codeUnitCompare);
  // Billing lines that carry no project leave every configured project in scope, and the heading says so.
  const projects =
    named.length === 0 ? [...configured] : named.filter((p) => configured.includes(p));
  const gaps = named
    .filter((p) => !configured.includes(p))
    .map((p) => `Gap: ${p} is not in [cost.bigquery] projects; its queries are not attributed`);
  const scope = new Set(projects);
  const jobs = readCostLines(db, {
    fromDay: input.range.fromDay,
    toDay: input.range.toDay,
    sources: [BIGQUERY_JOBS_SOURCE],
  }).filter((l) => l.subAccountId !== null && scope.has(l.subAccountId));
  const read = new Set(jobs.map((l) => l.subAccountId));
  // The sync's own reasons (no project id, a refused read, the byte cap, a month it could not read) come first: a
  // project that once synced can keep stale lines, and a missing read is never blamed on the region by guess.
  const synced = decodeCostSyncCursor(
    COST_SYNC_CURSOR_PREFIXES.bigquery_jobs,
    loadSchedulerState(db, BIGQUERY_JOBS_SOURCE)?.cursor ?? null,
  ).gaps;
  for (const p of projects) {
    const reason = Object.hasOwn(synced, p) ? synced[p] : undefined;
    if (reason !== undefined) gaps.push(`Gap: ${p}: ${reason}`);
    else if (!read.has(p)) {
      gaps.push(
        `Gap: no BigQuery query jobs read for ${p} in region ${input.bigquery.region} (storage-only cost, or check [cost.bigquery] region)`,
      );
    }
  }
  const withJobs = projects.filter((p) => read.has(p));
  if (withJobs.length === 0) return gaps;
  return [
    ...attributionText(warehouseAttribution(jobs, input.bigquery.pricePerTib), withJobs),
    ...gaps,
  ];
}
