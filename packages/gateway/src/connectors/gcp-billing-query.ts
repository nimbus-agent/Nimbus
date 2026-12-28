// Phase 7 (the Cost Pack, slice 13): reading a Cloud Billing export table through the BigQuery REST API
// (https://docs.cloud.google.com/bigquery/docs/reference/rest/v2/jobs/query, .../jobs/getQueryResults and
// .../tables/get) with the owner's `gcloud` access token. Pure of the store: it returns raw rows; the sync writes.
//
// Partition filter (C3): BigQuery bills the bytes a query scans, so the query is bounded by the table's PARTITION
// column. Google's export pages do not name it for the standard table, and the detailed table's own sample queries
// filter on `_PARTITIONTIME` (https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/detailed-usage;
// the standard page, .../standard-usage, filters on `usage_start_time` and `invoice.month` only). So the table's
// metadata is read first (`tables.get`, free): an ingestion-time table filters on `_PARTITIONTIME`; one partitioned
// on a column filters on that column (DATE or TIMESTAMP); an unpartitioned or range-partitioned table is filtered on
// `usage_start_time` alone. Every query also sets `maximumBytesBilled`, so a scan past `[cost.gcp] max_bytes_billed`
// fails and bills nothing.
//
// A reply is read whole or not at all: an incomplete job after the poll cap, a page token that does not advance, a
// row count that differs from `totalRows`, missing columns or too many pages is a retry or a `month_gap`, never a
// partial result.
import { GCP_ROW_COLUMNS, type GcpRawRow } from "../finops/gcp-billing-lines.ts";
import type { SyncContext } from "../sync/types.ts";
import { isRecord } from "../util/json-object.ts";
import {
  BQ_BASE,
  type BqCall,
  type BqDeps,
  type BqFail,
  bqRequest,
  runBqQuery,
} from "./_lib/bq-query.ts";

// The query runner moved to `_lib/bq-query.ts` (Phase 8 S4a); these names stay for the billing sync and its tests.
export const GCP_BQ_BASE = BQ_BASE;
// `GCP_QUERY_MAX_PAGES`: pages of one month's result; a longer result is a `month_gap`, never a partial write.
// `GCP_QUERY_MAX_POLLS`: polls of an unfinished job; then the month is retried.
export {
  BQ_QUERY_MAX_PAGES as GCP_QUERY_MAX_PAGES,
  BQ_QUERY_MAX_POLLS as GCP_QUERY_MAX_POLLS,
  BQ_QUERY_PAGE_SIZE as GCP_QUERY_PAGE_SIZE,
} from "./_lib/bq-query.ts";
/**
 * A failed read. `scanned` is true once BigQuery accepted the job (a scan may have been billed), so a retry would
 * bill another scan: the sync records it and does not rescan every day.
 */
export type GcpFail = BqFail;
export type GcpBqDeps = BqDeps;

export const GCP_COST_GAPS = {
  notConfigured:
    "GCP cost is not configured: set [cost.gcp] export_table to your Cloud Billing export table",
  noProject:
    "GCP cost runs its query in a project; store the GCP connector's project id (gcp.project_id)",
  access:
    "BigQuery refused the billing export read (the account needs bigquery.jobs.create in the project and read access to the export table)",
  notFound:
    "the Cloud Billing export table was not found (check [cost.gcp] export_table; the first export rows can take a day to arrive)",
  refused:
    "BigQuery refused the billing query (check that [cost.gcp] export_table is a Cloud Billing export)",
  bytes:
    "the billing query would scan more than [cost.gcp] max_bytes_billed; raise it, or check the export table's partitioning",
} as const;

/** The billing sync as a BigQuery caller: its id, limiter, noun and refusal texts. */
const GCP_CALL: BqCall = {
  serviceId: "gcp_billing",
  limiter: "gcp_billing",
  noun: "billing",
  gaps: GCP_COST_GAPS,
};

/** A reply member by name (BigQuery REST JSON, not an index item). */
const prop = (o: Record<string, unknown>, k: string): unknown => o[k];

// --- table metadata and the partition filter -------------------------------------------------------------------

/** How a query bounds its scan by the table's partition column. */
export type GcpPartition =
  | { readonly kind: "ingestion" }
  | { readonly kind: "column"; readonly name: string; readonly type: "TIMESTAMP" | "DATE" }
  | { readonly kind: "none" };

const COLUMN_RE = /^[A-Za-z_]\w{0,299}$/;

/** The partition scheme of a `tables.get` reply. */
export function partitionOf(meta: Record<string, unknown>): GcpPartition {
  const tp = prop(meta, "timePartitioning");
  if (!isRecord(tp)) return { kind: "none" };
  const field = tp["field"];
  if (field === undefined || field === null) return { kind: "ingestion" };
  if (typeof field !== "string" || !COLUMN_RE.test(field)) return { kind: "none" };
  const sch = prop(meta, "schema");
  const fields = isRecord(sch) && Array.isArray(sch["fields"]) ? (sch["fields"] as unknown[]) : [];
  const f = fields.find((x) => isRecord(x) && x["name"] === field);
  const type = isRecord(f) ? f["type"] : undefined;
  if (type === "TIMESTAMP" || type === "DATE") return { kind: "column", name: field, type };
  return { kind: "none" };
}

export async function readTablePartition(
  ctx: SyncContext,
  deps: GcpBqDeps,
  table: string,
): Promise<{ kind: "ok"; partition: GcpPartition } | GcpFail> {
  const [p, d, t] = table.split(".") as [string, string, string];
  const url = `${GCP_BQ_BASE}/projects/${encodeURIComponent(p)}/datasets/${encodeURIComponent(d)}/tables/${encodeURIComponent(t)}`;
  const r = await bqRequest(ctx, GCP_CALL, deps, url);
  if (r.kind !== "json") return r;
  return { kind: "ok", partition: partitionOf(r.body) };
}

// --- the query -------------------------------------------------------------------------------------------------

function partitionClause(p: GcpPartition): string {
  // A LOWER bound only: usage of the month can be exported (restated) into any later partition, and the month is
  // replaced whole, so an upper bound would drop late rows. The usage_start_time range below stays exact; the
  // day before the start covers usage that is exported just ahead of its own day.
  if (p.kind === "ingestion") {
    return "_PARTITIONTIME >= TIMESTAMP_SUB(TIMESTAMP(@start), INTERVAL 1 DAY) AND ";
  }
  if (p.kind === "column" && p.type === "DATE") {
    return `\`${p.name}\` >= DATE_SUB(DATE(@start), INTERVAL 1 DAY) AND `;
  }
  if (p.kind === "column") {
    return `\`${p.name}\` >= TIMESTAMP_SUB(TIMESTAMP(@start), INTERVAL 1 DAY) AND `;
  }
  return "";
}

/** The month's query. `table` has passed `GCP_EXPORT_TABLE_RE` (config), so interpolating it is safe. */
export function billingSql(table: string, partition: GcpPartition): string {
  // Every alias is new (never a table column's name), so no GROUP BY or expression can resolve to a table column.
  return `SELECT DATE(usage_start_time) AS usage_day, billing_account_id AS account_key, project.id AS project_key,
  project.name AS project_label, service.description AS service_name, sku.id AS sku_key,
  sku.description AS sku_name, location.region AS region_key, currency AS currency_code,
  usage.unit AS unit_name, cost_type AS cost_kind,
  TO_JSON_STRING(ARRAY(SELECT AS STRUCT key, value FROM UNNEST(IFNULL(labels, [])) ORDER BY key, value)) AS labels_json,
  SUM(cost) AS cost_sum,
  SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(IFNULL(credits, [])) c), 0)) AS credits_sum,
  SUM(usage.amount) AS quantity_sum
FROM \`${table}\`
WHERE ${partitionClause(partition)}usage_start_time >= TIMESTAMP(@start) AND usage_start_time < TIMESTAMP(@end)
GROUP BY usage_day, account_key, project_key, project_label, service_name, sku_key, sku_name, region_key, currency_code, unit_name, cost_kind, labels_json`;
}

export interface GcpQueryArgs {
  /** The project the job runs (and is billed) in. */
  readonly project: string;
  readonly table: string;
  readonly partition: GcpPartition;
  /** `YYYY-MM-DD`: the month's first day, and the exclusive end (the month's end, or tomorrow). */
  readonly start: string;
  readonly end: string;
  readonly maxBytesBilled: number;
}

/** One month's rows: the shared runner, with the billing SQL, the month's bounds and the billing columns. */
export async function runBillingQuery(
  ctx: SyncContext,
  deps: GcpBqDeps,
  args: GcpQueryArgs,
): Promise<{ kind: "ok"; rows: GcpRawRow[] } | GcpFail> {
  const r = await runBqQuery(ctx, deps, GCP_CALL, {
    project: args.project,
    sql: billingSql(args.table, args.partition),
    params: [
      { name: "start", value: args.start },
      { name: "end", value: args.end },
    ],
    columns: GCP_ROW_COLUMNS,
    maxBytesBilled: args.maxBytesBilled,
    label: args.start.slice(0, 7),
  });
  // Every GCP_ROW_COLUMNS member was checked present and read as a string or null.
  return r.kind === "ok" ? { kind: "ok", rows: r.rows as GcpRawRow[] } : r;
}
