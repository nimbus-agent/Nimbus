// Phase 8 S4c: Databricks DBUs by dbt model, Airflow task, job, notebook, SQL warehouse or user, read from
// `system.billing.usage` with a list-price estimate from `system.billing.list_prices`, as quantity-only cost lines
// (`finops/databricks-usage-lines.ts`). A companion of `databricks`: the same host and token (SHARED_CREDENTIAL_GRANTS).
// One statement per (workspace host, month) through the Statement Execution API on `[cost.databricks] warehouse_id`;
// a month is written whole or not at all, and a statement that ran and failed waits for the back-off day.
//
// The I29 egress row is the scheduler's `sync.run` row before this run. The token is never logged, put in a gap or in
// the cursor; a refused host is recorded under the fixed key `databricks`, never the stored value.
import type { NimbusCostDatabricksConfig } from "../config/cost-databricks-toml.ts";
import {
  COST_SYNC_CURSOR_PREFIXES,
  decodeCostSyncCursor,
  encodeCostSyncCursor,
} from "../finops/cost-source-gaps.ts";
import {
  DATABRICKS_USAGE_PROVIDER,
  DATABRICKS_USAGE_SOURCE,
  DBX_USAGE_COLUMNS,
  type DbxUsageRow,
  databricksUsageLines,
} from "../finops/databricks-usage-lines.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import { databricksHost } from "./_lib/databricks-host.ts";
import {
  type DatabricksCall,
  type DatabricksDeps,
  type DatabricksFail,
  runDatabricksStatement,
} from "./_lib/databricks-sql.ts";
import { type CostMonthOutcome, own, runCostAccounts } from "./cost-month-sync.ts";
import { nextScanDay, scanDue } from "./gcp-billing-rescan.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";
import { snowflakeUsageEndDay } from "./snowflake-usage-sync.ts";

export const DATABRICKS_USAGE_SERVICE_ID = DATABRICKS_USAGE_SOURCE;
const DAY_MS = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.databricks_usage;
/** The cursor key a refused host is recorded under (never the stored value). */
const REFUSED_HOST_KEY = "databricks";
/** How Unity Catalog grant problems surface (HTTP 200, state FAILED): the hint is worth showing. */
const GRANT_CODES: ReadonlySet<string> = new Set([
  "BAD_REQUEST",
  "PERMISSION_DENIED",
  "NOT_FOUND",
  "RESOURCE_DOES_NOT_EXIST",
]);
const GRANTS =
  "the token's user needs USE CATALOG system, USE SCHEMA and SELECT on system.billing, and CAN USE on [cost.databricks] warehouse_id";

export const DATABRICKS_USAGE_GAPS = {
  access: `Databricks refused the token or the warehouse (${GRANTS})`,
  badHost:
    "the stored Databricks host is not a public Databricks workspace URL (https://<workspace>.cloud.databricks.com, .azuredatabricks.net or .gcp.databricks.com); private-link, custom and sovereign-cloud hosts are not read",
  failed: (codeOrState: string): string =>
    GRANT_CODES.has(codeOrState)
      ? `Databricks refused the usage statement (${codeOrState}: ${GRANTS})`
      : `the usage statement ended ${codeOrState}`,
  http: (status: number): string =>
    `Databricks answered the usage statement with HTTP ${String(status)}`,
} as const;

const CALL: DatabricksCall = {
  serviceId: DATABRICKS_USAGE_SERVICE_ID,
  limiter: "databricks_usage",
  noun: "usage",
  gaps: {
    access: DATABRICKS_USAGE_GAPS.access,
    failed: DATABRICKS_USAGE_GAPS.failed,
    http: DATABRICKS_USAGE_GAPS.http,
  },
};

/** A trimmed, non-blank value cut to 100 characters, or NULL. */
const v = (expr: string): string => `NULLIF(LEFT(TRIM(${expr}), 100), '')`;
const tag = (k: string): string => v(`try_element_at(custom_tags, '${k}')`);

/**
 * The month's statement (no interpolation: `:from_date` / `:to_date` are DATE parameters). Each usage row gets ONE
 * list price before anything is summed (`QUALIFY` on its row number), so a row never fans out; priced and unpriced
 * DBUs are grouped apart (`price_missing`), so a partial estimate never stands for a whole group; retractions are
 * kept and a group that sums to `<= 0` is dropped.
 */
export function databricksUsageSql(): string {
  return `WITH u AS (
  SELECT usage_date, COALESCE(CAST(workspace_id AS STRING), '') AS workspace_id, COALESCE(sku_name, '') AS sku_name,
    cloud, usage_unit, usage_quantity, usage_start_time, custom_tags, usage_metadata, identity_metadata,
    ROW_NUMBER() OVER (PARTITION BY usage_date ORDER BY record_id) AS rid
  FROM system.billing.usage
  WHERE usage_date >= :from_date AND usage_date < :to_date AND usage_unit = 'DBU'
),
priced AS (
  SELECT u.*, TRY_CAST(lp.pricing.effective_list.default AS DECIMAL(38, 18)) AS price
  FROM u
  LEFT JOIN system.billing.list_prices lp
    ON lp.sku_name = u.sku_name AND lp.cloud = u.cloud AND lp.usage_unit = u.usage_unit AND lp.currency_code = 'USD'
    AND u.usage_start_time >= lp.price_start_time
    AND (lp.price_end_time IS NULL OR u.usage_start_time < lp.price_end_time)
  QUALIFY ROW_NUMBER() OVER (PARTITION BY u.usage_date, u.rid ORDER BY lp.price_start_time DESC) = 1
),
fields AS (
  SELECT usage_date, workspace_id, sku_name, usage_quantity, price, price IS NULL AS price_missing,
    COALESCE(${tag("dbt_node_id")}, ${tag("dbt_model")}) AS dbt_v,
    ${tag("airflow_dag_id")} AS dag_v, ${tag("airflow_task_id")} AS task_v,
    ${v("usage_metadata.job_id")} AS job_v, ${v("usage_metadata.notebook_id")} AS nb_v,
    ${v("usage_metadata.warehouse_id")} AS wh_v,
    COALESCE(${v("identity_metadata.run_as")}, ${v("identity_metadata.owned_by")}) AS user_v
  FROM priced
),
keyed AS (
  SELECT usage_date, workspace_id, sku_name, usage_quantity, price, price_missing,
    CASE
      WHEN dbt_v IS NOT NULL THEN 'dbt:' || dbt_v
      WHEN dag_v IS NOT NULL AND task_v IS NOT NULL THEN 'airflow:' || dag_v || '/' || task_v
      WHEN job_v IS NOT NULL THEN 'job:' || job_v
      WHEN nb_v IS NOT NULL THEN 'notebook:' || nb_v
      WHEN wh_v IS NOT NULL THEN 'warehouse:' || wh_v
      WHEN user_v IS NOT NULL THEN 'user:' || user_v
      ELSE ''
    END AS attribution,
    CASE
      WHEN dbt_v IS NOT NULL THEN 'dbt'
      WHEN dag_v IS NOT NULL AND task_v IS NOT NULL THEN 'airflow'
      WHEN job_v IS NOT NULL THEN 'job'
      WHEN nb_v IS NOT NULL THEN 'notebook'
      WHEN wh_v IS NOT NULL THEN 'warehouse'
      WHEN user_v IS NOT NULL THEN 'user'
      ELSE 'none'
    END AS attribution_kind
  FROM fields
)
SELECT CAST(usage_date AS STRING) AS usage_date, workspace_id, attribution, attribution_kind, sku_name AS sku,
  CAST(SUM(usage_quantity) AS STRING) AS dbus,
  CASE WHEN price_missing OR SUM(usage_quantity * price) < 0 THEN NULL
    ELSE CAST(SUM(usage_quantity * price) AS STRING) END AS list_usd
FROM keyed
GROUP BY usage_date, workspace_id, attribution, attribution_kind, sku_name, price_missing
HAVING SUM(usage_quantity) > 0`;
}

export type DatabricksUsageSyncableOptions = {
  /** `[cost.databricks]`, read at every run; null when the cost config could not be read (the cursor is kept). */
  readonly databricks: () => NimbusCostDatabricksConfig | null;
  /** Test seams. */
  readonly now?: () => number;
  readonly fetch?: DatabricksDeps["fetch"];
  readonly sleep?: DatabricksDeps["sleep"];
};

type MonthDeps = {
  readonly ctx: SyncContext;
  readonly deps: DatabricksDeps;
  readonly origin: string;
  readonly token: string;
  readonly warehouseId: string;
  readonly nowMs: number;
  readonly today: string;
  readonly failedScan: Record<string, Record<string, string>>;
};

/** A failure after Databricks accepted the statement: always a gap naming the next attempt. */
function failedScanGap(r: DatabricksFail, month: string, today: string): CostMonthOutcome {
  const next = nextScanDay(today, month, today);
  const why =
    r.kind === "retry"
      ? `a Databricks request failed after the ${month} statement started`
      : r.reason;
  return {
    kind: "month_gap",
    reason: `${why}; the next statement (which uses warehouse time) runs on ${next}`,
  };
}

async function syncMonth(m: MonthDeps, host: string, month: string): Promise<CostMonthOutcome> {
  const failed = m.failedScan[host] ?? {};
  m.failedScan[host] = failed;
  const failedDay = own(failed, month);
  if (!scanDue(failedDay, month, m.today)) {
    return {
      kind: "month_gap",
      reason: `the ${month} usage statement failed on ${failedDay as string}; the next one runs on ${nextScanDay(failedDay as string, month, m.today)}`,
    };
  }
  const end = snowflakeUsageEndDay(month, m.nowMs);
  if (end <= `${month}-01`) return { kind: "ok", lines: 0, bytes: 0 };
  const scanned = (r: DatabricksFail): CostMonthOutcome => {
    failed[month] = m.today;
    return failedScanGap(r, month, m.today);
  };
  const q = await runDatabricksStatement(m.ctx, m.deps, CALL, {
    origin: m.origin,
    token: m.token,
    statement: databricksUsageSql(),
    params: [
      { name: "from_date", value: `${month}-01` },
      { name: "to_date", value: end },
    ],
    warehouseId: m.warehouseId,
    columns: DBX_USAGE_COLUMNS,
    label: month,
  });
  if (q.kind !== "ok") return q.scanned === true ? scanned(q) : q;
  const mapped = databricksUsageLines(q.rows as DbxUsageRow[], host, month);
  if (mapped.skipped > 0) {
    return scanned({
      kind: "month_gap",
      reason: `${String(mapped.skipped)} ${mapped.skipped === 1 ? "row" : "rows"} of the ${month} usage result could not be read; that month was not updated`,
    });
  }
  try {
    m.ctx.replaceCostLinesForMonth(
      { provider: DATABRICKS_USAGE_PROVIDER, billingAccountId: host, month },
      mapped.lines,
    );
  } catch (e) {
    m.ctx.logger.warn(
      { serviceId: DATABRICKS_USAGE_SERVICE_ID, month, err: e instanceof Error ? e.name : "error" },
      "databricks_usage sync: the lines were refused; retrying next run",
    );
    return { kind: "retry" };
  }
  delete failed[month];
  return { kind: "ok", lines: mapped.lines.length, bytes: 0 };
}

export function createDatabricksUsageSyncable(options: DatabricksUsageSyncableOptions): Syncable {
  return {
    serviceId: DATABRICKS_USAGE_SERVICE_ID,
    defaultIntervalMs: DAY_MS,
    initialSyncDepthDays: 62,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      const warehouseId = options.databricks()?.warehouseId ?? null;
      const prev = decodeCostSyncCursor(PREFIX, cursor);
      const keepCursor = (): SyncResult =>
        syncPassCursorSuccess(t0, 0, cursor ?? encodeCostSyncCursor(PREFIX, prev), 0);
      if (warehouseId === null) return keepCursor();
      const [rawHost, rawToken] = await Promise.all([
        ctx.getSharedSecret("databricks", "host"),
        ctx.getSharedSecret("databricks", "token"),
      ]);
      const token = rawToken?.trim() ?? "";
      if ((rawHost?.trim() ?? "") === "" || token === "") return keepCursor();
      const host = databricksHost(rawHost ?? "");
      if (host === null) {
        return syncPassCursorSuccess(
          t0,
          0,
          encodeCostSyncCursor(PREFIX, {
            gaps: { [REFUSED_HOST_KEY]: DATABRICKS_USAGE_GAPS.badHost },
            synced: {},
            pending: {},
          }),
          0,
        );
      }
      const nowMs = (options.now ?? Date.now)();
      const keepFailed = own(prev.failedScan ?? {}, host.hostname);
      const m: MonthDeps = {
        ctx,
        deps: {
          fetch: options.fetch ?? ((url, init) => fetchSameOriginOnly(url, init)),
          sleep: options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
        },
        origin: host.origin,
        token,
        warehouseId,
        nowMs,
        today: new Date(nowMs).toISOString().slice(0, 10),
        failedScan: keepFailed === undefined ? {} : { [host.hostname]: { ...keepFailed } },
      };
      const run = await runCostAccounts(prev, [host.hostname], nowMs, (h, month) =>
        syncMonth(m, h, month),
      );
      const failedScan = Object.fromEntries(
        Object.entries(m.failedScan).filter(([, months]) => Object.keys(months).length > 0),
      );
      return syncPassCursorSuccess(
        t0,
        run.bytes,
        encodeCostSyncCursor(PREFIX, {
          ...run.cursor,
          ...(Object.keys(failedScan).length > 0 ? { failedScan } : {}),
        }),
        run.lines,
      );
    },
  };
}
