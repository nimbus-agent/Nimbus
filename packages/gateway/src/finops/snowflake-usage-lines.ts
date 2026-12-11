// Phase 8 S4b: Snowflake credits per (day, warehouse, attribution key) from the usage sync's statement, as
// QUANTITY-ONLY cost lines (`priced: false`, `billedCost` 0, unit `credits`). Snowflake's money reaches Nimbus only
// through a FOCUS import or Vantage, so these never carry money and never reach the cost views
// (`ATTRIBUTION_SOURCES`); `warehouse-attribution.ts` reads them for the `cost why` block only.
//
// This module owns the result columns and the source id, so `connectors/snowflake-usage-sync.ts` imports them and
// `finops/` never imports `connectors/` (static rule D48).
import type { CostLine } from "./cost-line.ts";

export const SNOWFLAKE_USAGE_SOURCE = "snowflake_usage";
export const SNOWFLAKE_USAGE_PROVIDER = "snowflake";

export const SF_USAGE_COLUMNS = [
  "charge_day",
  "warehouse",
  "attribution",
  "attribution_kind",
  "credits",
] as const;
export type SfUsageColumn = (typeof SF_USAGE_COLUMNS)[number];
export type SfUsageRow = Readonly<Record<SfUsageColumn, string | null>>;

export const SF_ATTRIBUTION_KINDS = ["dbt", "airflow", "tag", "user", "none", "idle"] as const;
const KINDS: ReadonlySet<string> = new Set(SF_ATTRIBUTION_KINDS);

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** A non-negative decimal as Snowflake renders a NUMBER or FLOAT: digits, an optional fraction and exponent. */
const DECIMAL_RE = /^\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/;

export interface SnowflakeUsageLinesResult {
  readonly lines: readonly CostLine[];
  /** Rows that could not be read (a month with any is not written by the sync). */
  readonly skipped: number;
}

function lineOf(r: SfUsageRow, account: string, month: string): CostLine | null {
  const { charge_day: day, warehouse, attribution, attribution_kind: kind, credits } = r;
  if (day === null || !DAY_RE.test(day) || !day.startsWith(`${month}-`)) return null;
  if (kind === null || !KINDS.has(kind) || attribution === null || warehouse === null) return null;
  if (credits === null || !DECIMAL_RE.test(credits)) return null;
  const quantity = Number(credits);
  if (!Number.isFinite(quantity)) return null;
  return {
    source: SNOWFLAKE_USAGE_SOURCE,
    provider: SNOWFLAKE_USAGE_PROVIDER,
    billingAccountId: account,
    billingPeriod: month,
    chargeDay: day,
    subAccountId: warehouse,
    subAccountName: null,
    serviceName: "Snowflake",
    serviceCategory: null,
    regionId: null,
    resourceId: null,
    resourceName: null,
    skuId: null,
    chargeCategory: "usage",
    billedCost: 0,
    effectiveCost: null,
    currency: "USD",
    tags: { attribution, attribution_kind: kind, pricing: "credits" },
    repo: null,
    workflow: null,
    model: null,
    importId: `${SNOWFLAKE_USAGE_SOURCE}:${account}:${month}`,
    consumedQuantity: quantity,
    consumedUnit: "credits",
    priced: false,
  };
}

/** One account's month of aggregated usage rows. */
export function snowflakeUsageLines(
  rows: readonly SfUsageRow[],
  account: string,
  month: string,
): SnowflakeUsageLinesResult {
  const lines: CostLine[] = [];
  let skipped = 0;
  for (const r of rows) {
    const line = lineOf(r, account, month);
    if (line === null) skipped += 1;
    else lines.push(line);
  }
  return { lines, skipped };
}
