// Phase 8 S4a: BigQuery query jobs for cost attribution. A companion of `gcp` (`bigquery_jobs`), like `gcp_billing`:
// it reads the Vault's shared `gcp.*` credentials through its grant, mints a token with `gcloud`, and runs one
// query a (project, month) in `gcp.project_id`, located in `[cost.bigquery] region`, over the listed project's
// `INFORMATION_SCHEMA.JOBS` (https://docs.cloud.google.com/bigquery/docs/information-schema-jobs). Only aggregates
// leave BigQuery: rows per (day, attribution key, pricing); no query text, job id or table name.
//
// The lines are quantity-only (`finops/bigquery-jobs-lines.ts`) and are written per (project, month) ONCE through
// `replaceCostLinesForMonth` (D24): the query reads the whole month. A month with an unreadable row is not written.
// A failed scan backs off per project (`gcp-billing-rescan.ts`). Nothing is read until `projects` is set.
import type { NimbusCostBigqueryConfig } from "../config/cost-bigquery-toml.ts";
import {
  BIGQUERY_JOBS_PROVIDER,
  BIGQUERY_JOBS_SOURCE,
  BQ_JOBS_COLUMNS,
  type BqJobsRow,
  bigqueryJobsLines,
} from "../finops/bigquery-jobs-lines.ts";
import {
  COST_SYNC_CURSOR_PREFIXES,
  decodeCostSyncCursor,
  encodeCostSyncCursor,
} from "../finops/cost-source-gaps.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import { type BqCall, type BqDeps, type BqFail, runBqQuery } from "./_lib/bq-query.ts";
import { type GcpAuth, gcloudPrintAccessToken, resolveGcpAuth } from "./_lib/gcp-auth.ts";
import { aiCostEndDay } from "./ai-cost-sync.ts";
import { type CostMonthOutcome, own, runCostAccounts } from "./cost-month-sync.ts";
import { failedScanOutcome, nextScanDay, scanDue } from "./gcp-billing-rescan.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";

export const BIGQUERY_JOBS_SERVICE_ID = BIGQUERY_JOBS_SOURCE;
const DAY_MS = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.bigquery_jobs;

export const BIGQUERY_JOBS_GAPS = {
  noProject:
    "BigQuery attribution runs its query in a project; store the GCP connector's project id (gcp.project_id)",
  access:
    "BigQuery refused the jobs read (the account needs bigquery.jobs.create in gcp.project_id and bigquery.jobs.listAll in this project)",
  notFound: "INFORMATION_SCHEMA.JOBS was not found for this project (check [cost.bigquery] region)",
  refused: "BigQuery refused the jobs query",
  bytes: "the jobs query would scan more than [cost.bigquery] max_bytes_billed; raise it",
} as const;

const CALL: BqCall = {
  serviceId: BIGQUERY_JOBS_SERVICE_ID,
  limiter: "bigquery_jobs",
  noun: "jobs",
  gaps: BIGQUERY_JOBS_GAPS,
};

/** A label's value, empty treated as absent (GCP allows empty label values). */
const label = (key: string): string =>
  `NULLIF((SELECT l.value FROM UNNEST(IFNULL(labels, [])) AS l WHERE l.key = '${key}' LIMIT 1), '')`;

/**
 * The month's query for one project. `project` and `region` passed the config's closed alphabets, so interpolating
 * them is safe. The CTE `jobs` (not the reserved `rows`) projects scalars first, so the outer GROUP BY never groups
 * by a subquery; `keyed` derives the attribution in order: dbt model, Airflow task, dbt run, user, none.
 */
export function bigqueryJobsSql(project: string, region: string): string {
  return `WITH jobs AS (
  SELECT DATE(creation_time) AS day_key, NULLIF(user_email, '') AS user_key,
    reservation_id IS NOT NULL AS reserved,
    COALESCE(total_bytes_billed, 0) AS bytes_n, COALESCE(total_slot_ms, 0) AS slots_n,
    ${label("node_id")} AS dbt_node, ${label("airflow-dag")} AS af_dag,
    ${label("airflow-task")} AS af_task, ${label("dbt_invocation_id")} AS dbt_run
  FROM \`${project}\`.\`region-${region}\`.INFORMATION_SCHEMA.JOBS
  WHERE creation_time >= TIMESTAMP(@from) AND creation_time < TIMESTAMP(@to)
    AND job_type = 'QUERY' AND state = 'DONE'
    AND (statement_type IS NULL OR statement_type != 'SCRIPT')
),
keyed AS (
  SELECT day_key, reserved, bytes_n, slots_n,
    CASE
      WHEN dbt_node IS NOT NULL THEN CONCAT('dbt:', dbt_node)
      WHEN af_dag IS NOT NULL AND af_task IS NOT NULL THEN CONCAT('airflow:', af_dag, '/', af_task)
      WHEN dbt_run IS NOT NULL THEN CONCAT('dbt-run:', dbt_run)
      WHEN user_key IS NOT NULL THEN CONCAT('user:', user_key)
      ELSE ''
    END AS attribution_key,
    CASE
      WHEN dbt_node IS NOT NULL THEN 'dbt'
      WHEN af_dag IS NOT NULL AND af_task IS NOT NULL THEN 'airflow'
      WHEN dbt_run IS NOT NULL THEN 'dbt_run'
      WHEN user_key IS NOT NULL THEN 'user'
      ELSE 'none'
    END AS kind_key
  FROM jobs
)
SELECT CAST(day_key AS STRING) AS charge_day, attribution_key AS attribution, kind_key AS attribution_kind,
  IF(reserved, 'reservation', 'on_demand') AS pricing,
  SUM(bytes_n) AS bytes_billed, SUM(slots_n) AS slot_ms
FROM keyed
GROUP BY charge_day, attribution, attribution_kind, pricing`;
}

export type BigqueryJobsSyncableOptions = {
  /** `[cost.bigquery]`, read at every run; null when the cost config could not be read (the cursor is kept whole). */
  readonly bigquery: () => NimbusCostBigqueryConfig | null;
  /** Test seams. */
  readonly now?: () => number;
  readonly fetch?: typeof fetchSameOriginOnly;
  readonly mintAccessToken?: (auth: GcpAuth) => Promise<string | null>;
};

type MonthDeps = {
  readonly ctx: SyncContext;
  readonly deps: BqDeps;
  readonly cfg: NimbusCostBigqueryConfig;
  readonly execProject: string;
  readonly nowMs: number;
  readonly today: string;
  readonly failedScan: Record<string, Record<string, string>>;
};

/** One project's month: the query, the mapped lines, the write; a failed scan is recorded for the back-off. */
async function syncMonth(m: MonthDeps, project: string, month: string): Promise<CostMonthOutcome> {
  const failed = m.failedScan[project] ?? {};
  m.failedScan[project] = failed;
  const failedDay = own(failed, month);
  if (!scanDue(failedDay, month, m.today)) {
    return {
      kind: "month_gap",
      reason: `the ${month} jobs scan failed on ${failedDay as string}; the next billed scan runs on ${nextScanDay(failedDay as string, month, m.today)}`,
    };
  }
  const scanned = (r: BqFail): BqFail => {
    failed[month] = m.today;
    return failedScanOutcome(r, month);
  };
  const q = await runBqQuery(m.ctx, m.deps, CALL, {
    project: m.execProject,
    location: m.cfg.region,
    sql: bigqueryJobsSql(project, m.cfg.region),
    params: [
      { name: "from", value: `${month}-01` },
      { name: "to", value: aiCostEndDay(month, m.nowMs) },
    ],
    columns: BQ_JOBS_COLUMNS,
    maxBytesBilled: m.cfg.maxBytesBilled,
    label: month,
  });
  if (q.kind !== "ok") return q.scanned === true ? scanned(q) : q;
  // Every BQ_JOBS_COLUMNS member was checked present and read as a string or null.
  const mapped = bigqueryJobsLines(q.rows as BqJobsRow[], project, month);
  if (mapped.skipped > 0) {
    return scanned({
      kind: "month_gap",
      reason: `${String(mapped.skipped)} ${mapped.skipped === 1 ? "row" : "rows"} of the ${month} jobs result could not be read; that month was not updated`,
    });
  }
  try {
    m.ctx.replaceCostLinesForMonth(
      { provider: BIGQUERY_JOBS_PROVIDER, billingAccountId: project, month },
      mapped.lines,
    );
  } catch (e) {
    m.ctx.logger.warn(
      {
        serviceId: BIGQUERY_JOBS_SERVICE_ID,
        month,
        err: e instanceof Error ? e.message : String(e),
      },
      "bigquery_jobs sync: the lines were refused; retrying next run",
    );
    return { kind: "retry" };
  }
  delete failed[month];
  return { kind: "ok", lines: mapped.lines.length, bytes: 0 };
}

export function createBigqueryJobsSyncable(options: BigqueryJobsSyncableOptions): Syncable {
  return {
    serviceId: BIGQUERY_JOBS_SERVICE_ID,
    defaultIntervalMs: DAY_MS,
    initialSyncDepthDays: 62,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      const cfg = options.bigquery();
      // Not configured (or the cost config was refused): nothing is read and no gap is recorded.
      if (cfg === null || cfg.projects.length === 0) {
        const empty = { gaps: {}, synced: {}, pending: {} };
        return syncPassCursorSuccess(t0, 0, cursor ?? encodeCostSyncCursor(PREFIX, empty), 0);
      }
      const prev = decodeCostSyncCursor(PREFIX, cursor);
      const keepFailed = (): Record<string, Record<string, string>> => {
        const out: Record<string, Record<string, string>> = {};
        for (const p of cfg.projects) {
          const v = own(prev.failedScan ?? {}, p);
          if (v !== undefined) out[p] = { ...v };
        }
        return out;
      };
      /** A cursor map kept only for the projects still listed (a removed project leaves nothing behind). */
      const listed = <T>(m: Readonly<Record<string, T>>): Record<string, T> => {
        const out: Record<string, T> = {};
        for (const p of cfg.projects) {
          const v = own(m, p);
          if (v !== undefined) out[p] = v;
        }
        return out;
      };
      const idle = (gaps: Record<string, string>): SyncResult =>
        syncPassCursorSuccess(
          t0,
          0,
          encodeCostSyncCursor(PREFIX, {
            gaps: listed(gaps),
            synced: listed(prev.synced),
            pending: listed(prev.pending),
            failedScan: keepFailed(),
          }),
          0,
        );
      const auth = resolveGcpAuth(
        await ctx.getSharedSecret("gcp", "credentials_json_path"),
        await ctx.getSharedSecret("gcp", "auth_source"),
      );
      if (auth === null) return idle(prev.gaps);
      const execProject = (await ctx.getSharedSecret("gcp", "project_id"))?.trim() ?? "";
      if (execProject === "") {
        return idle(Object.fromEntries(cfg.projects.map((p) => [p, BIGQUERY_JOBS_GAPS.noProject])));
      }
      const token = await (options.mintAccessToken ?? gcloudPrintAccessToken)(auth);
      if (token === null) {
        ctx.logger.warn(
          { serviceId: BIGQUERY_JOBS_SERVICE_ID },
          "bigquery_jobs sync: gcloud token mint failed",
        );
        return idle(prev.gaps);
      }
      const nowMs = (options.now ?? Date.now)();
      const m: MonthDeps = {
        ctx,
        deps: { fetch: options.fetch ?? fetchSameOriginOnly, token },
        cfg,
        execProject,
        nowMs,
        today: new Date(nowMs).toISOString().slice(0, 10),
        failedScan: keepFailed(),
      };
      const run = await runCostAccounts(prev, cfg.projects, nowMs, (project, month) =>
        syncMonth(m, project, month),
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
