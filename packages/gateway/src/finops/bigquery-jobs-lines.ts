// Phase 8 S4a: BigQuery query jobs, aggregated per (day, attribution key, pricing) by the sync's SQL, as
// QUANTITY-ONLY cost lines (`priced: false`, `billedCost` 0): TiB billed under on-demand pricing, slot-hours under a
// reservation. The money of those queries is already on the GCP billing export's BigQuery lines, so these never
// carry money and never reach the cost views (`ATTRIBUTION_SOURCES` in `cost-view-input.ts`); the attribution view
// (`warehouse-attribution.ts`) prices them for its estimate only.
//
// This module owns the result columns and the source id, so `connectors/bigquery-jobs-sync.ts` imports them and
// `finops/` never imports `connectors/` (static rule D48: pure, no network, no connector, no model).
import type { CostLine } from "./cost-line.ts";

export const BIGQUERY_JOBS_SOURCE = "bigquery_jobs";
export const BIGQUERY_JOBS_PROVIDER = "gcp";

export const BQ_JOBS_COLUMNS = [
  "charge_day",
  "attribution",
  "attribution_kind",
  "pricing",
  "bytes_billed",
  "slot_ms",
] as const;
export type BqJobsColumn = (typeof BQ_JOBS_COLUMNS)[number];
export type BqJobsRow = Readonly<Record<BqJobsColumn, string | null>>;

export const ATTRIBUTION_KINDS = ["dbt", "airflow", "dbt_run", "user", "none"] as const;
export type AttributionKind = (typeof ATTRIBUTION_KINDS)[number];
const KINDS: ReadonlySet<string> = new Set(ATTRIBUTION_KINDS);

const TIB = 2 ** 40;
const HOUR_MS = 3_600_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const COUNT_RE = /^\d+$/;

export interface BigqueryJobsLinesResult {
  readonly lines: readonly CostLine[];
  /** Rows that could not be read (a month with any is not written by the sync). */
  readonly skipped: number;
}

function lineOf(r: BqJobsRow, project: string, month: string): CostLine | null {
  const day = r.charge_day;
  const kind = r.attribution_kind;
  const attribution = r.attribution;
  const pricing = r.pricing;
  if (day === null || !DAY_RE.test(day) || !day.startsWith(`${month}-`)) return null;
  if (kind === null || !KINDS.has(kind) || attribution === null) return null;
  if (pricing !== "on_demand" && pricing !== "reservation") return null;
  const raw = pricing === "on_demand" ? r.bytes_billed : r.slot_ms;
  if (raw === null || !COUNT_RE.test(raw)) return null;
  const quantity = pricing === "on_demand" ? Number(raw) / TIB : Number(raw) / HOUR_MS;
  return {
    source: BIGQUERY_JOBS_SOURCE,
    provider: BIGQUERY_JOBS_PROVIDER,
    billingAccountId: project,
    billingPeriod: month,
    chargeDay: day,
    subAccountId: project,
    subAccountName: null,
    serviceName: "BigQuery",
    serviceCategory: null,
    regionId: null,
    resourceId: null,
    resourceName: null,
    skuId: null,
    chargeCategory: "usage",
    billedCost: 0,
    effectiveCost: null,
    currency: "USD",
    // Stored exactly as the SQL grouped it, so two group keys never collide on the grain index.
    tags: { attribution, attribution_kind: kind, pricing },
    repo: null,
    workflow: null,
    model: null,
    importId: `${BIGQUERY_JOBS_SOURCE}:${project}:${month}`,
    consumedQuantity: quantity,
    consumedUnit: pricing === "on_demand" ? "TiB" : "slot_hours",
    priced: false,
  };
}

/** One project's month of aggregated job rows. */
export function bigqueryJobsLines(
  rows: readonly BqJobsRow[],
  project: string,
  month: string,
): BigqueryJobsLinesResult {
  const lines: CostLine[] = [];
  let skipped = 0;
  for (const r of rows) {
    const line = lineOf(r, project, month);
    if (line === null) skipped += 1;
    else lines.push(line);
  }
  return { lines, skipped };
}
