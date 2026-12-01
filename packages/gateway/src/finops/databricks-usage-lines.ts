// Phase 8 S4c: Databricks DBUs per (day, workspace, attribution key, SKU, priced-or-not) from the usage sync's
// statement over `system.billing.usage`, as QUANTITY-ONLY cost lines (`priced: false`, `billedCost` 0, unit `DBU`).
// The list-price estimate rides in the `list_usd` tag of a priced line only, so an unpriced DBU is never $0. These
// lines never reach the cost views (`ATTRIBUTION_SOURCES`); `databricks-attribution.ts` reads them for `cost why`.
//
// This module owns the result columns and the source id, so `connectors/databricks-usage-sync.ts` imports them and
// `finops/` never imports `connectors/` (static rule D48).
import type { CostLine } from "./cost-line.ts";

export const DATABRICKS_USAGE_SOURCE = "databricks_usage";
export const DATABRICKS_USAGE_PROVIDER = "databricks";

export const DBX_USAGE_COLUMNS = [
  "usage_date",
  "workspace_id",
  "attribution",
  "attribution_kind",
  "sku",
  "dbus",
  "list_usd",
] as const;
export type DbxUsageColumn = (typeof DBX_USAGE_COLUMNS)[number];
export type DbxUsageRow = Readonly<Record<DbxUsageColumn, string | null>>;

export const DBX_ATTRIBUTION_KINDS = [
  "dbt",
  "airflow",
  "job",
  "notebook",
  "warehouse",
  "user",
  "none",
] as const;
const KINDS: ReadonlySet<string> = new Set(DBX_ATTRIBUTION_KINDS);

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** A non-negative decimal as Databricks renders a DECIMAL or DOUBLE in JSON_ARRAY. */
const DECIMAL_RE = /^\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/;

export interface DatabricksUsageLinesResult {
  readonly lines: readonly CostLine[];
  /** Rows that could not be read (a month with any is not written by the sync). */
  readonly skipped: number;
}

function lineOf(r: DbxUsageRow, host: string, month: string): CostLine | null {
  const { usage_date: day, workspace_id: workspace, attribution, attribution_kind: kind } = r;
  if (day === null || !DAY_RE.test(day) || !day.startsWith(`${month}-`)) return null;
  if (kind === null || !KINDS.has(kind) || attribution === null || workspace === null) return null;
  if (r.sku === null || r.dbus === null || !DECIMAL_RE.test(r.dbus)) return null;
  const dbus = Number(r.dbus);
  if (!Number.isFinite(dbus) || dbus <= 0) return null;
  if (
    r.list_usd !== null &&
    !(DECIMAL_RE.test(r.list_usd) && Number.isFinite(Number(r.list_usd)))
  ) {
    return null;
  }
  return {
    source: DATABRICKS_USAGE_SOURCE,
    provider: DATABRICKS_USAGE_PROVIDER,
    billingAccountId: host,
    billingPeriod: month,
    chargeDay: day,
    subAccountId: workspace,
    subAccountName: null,
    serviceName: "Databricks",
    serviceCategory: null,
    regionId: null,
    resourceId: null,
    resourceName: null,
    skuId: r.sku,
    chargeCategory: "usage",
    billedCost: 0,
    effectiveCost: null,
    currency: "USD",
    tags: {
      attribution,
      attribution_kind: kind,
      sku: r.sku,
      ...(r.list_usd === null ? {} : { list_usd: r.list_usd }),
    },
    repo: null,
    workflow: null,
    model: null,
    importId: `${DATABRICKS_USAGE_SOURCE}:${host}:${month}`,
    consumedQuantity: dbus,
    consumedUnit: "DBU",
    priced: false,
  };
}

/** One workspace host's month of aggregated usage rows. */
export function databricksUsageLines(
  rows: readonly DbxUsageRow[],
  host: string,
  month: string,
): DatabricksUsageLinesResult {
  const lines: CostLine[] = [];
  let skipped = 0;
  for (const r of rows) {
    const line = lineOf(r, host, month);
    if (line === null) skipped += 1;
    else lines.push(line);
  }
  return { lines, skipped };
}
