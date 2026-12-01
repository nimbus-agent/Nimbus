// Phase 8 S4b: Snowflake credits by dbt model, Airflow task, query tag or user, read from
// SNOWFLAKE.ACCOUNT_USAGE.QUERY_ATTRIBUTION_HISTORY, with each warehouse's idle credits from
// WAREHOUSE_METERING_HISTORY, as quantity-only cost lines (`finops/snowflake-usage-lines.ts`). One statement per
// (account, month) through the SQL API with a JWT minted per run from the stored key pair (owner ruling 2026-12-01).
// A month is written whole or not at all; a statement that ran and failed is not retried before the back-off day,
// because it used warehouse credits. Nothing is read until `[cost.snowflake] warehouse` is set.
//
// The I29 egress row is the scheduler's `sync.run` row before this run, like every cost sync. The key and the JWT are
// never logged, never put in a gap, never in the cursor.
import { randomUUID } from "node:crypto";

import type { NimbusCostSnowflakeConfig } from "../config/cost-snowflake-toml.ts";
import {
  COST_SYNC_CURSOR_PREFIXES,
  decodeCostSyncCursor,
  encodeCostSyncCursor,
} from "../finops/cost-source-gaps.ts";
import {
  SF_USAGE_COLUMNS,
  type SfUsageRow,
  SNOWFLAKE_USAGE_PROVIDER,
  SNOWFLAKE_USAGE_SOURCE,
  snowflakeUsageLines,
} from "../finops/snowflake-usage-lines.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import { mintSnowflakeJwt, snowflakeHost } from "./_lib/snowflake-keypair-jwt.ts";
import {
  runSnowflakeStatement,
  type SnowflakeCall,
  type SnowflakeDeps,
  type SnowflakeFail,
} from "./_lib/snowflake-sql.ts";
import { type CostMonthOutcome, own, runCostAccounts } from "./cost-month-sync.ts";
import { nextScanDay, scanDue } from "./gcp-billing-rescan.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";

export const SNOWFLAKE_USAGE_SERVICE_ID = SNOWFLAKE_USAGE_SOURCE;
const DAY_MS = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.snowflake_usage;
/** Snowflake error codes that mean an object is missing or not authorised: the setup hint is worth showing. */
const GRANT_CODES: ReadonlySet<string> = new Set(["002003", "002043", "003001"]);

export const SNOWFLAKE_USAGE_GAPS = {
  access:
    "Snowflake refused the usage read (the user's role needs the SNOWFLAKE.USAGE_VIEWER database role and USAGE on [cost.snowflake] warehouse)",
  badAccount:
    "the stored Snowflake account is not an account identifier Nimbus can reach (run nimbus connector auth snowflake again)",
  key: "the stored Snowflake private key could not be used (run nimbus connector auth snowflake again)",
  refused: (code: string): string =>
    GRANT_CODES.has(code)
      ? `Snowflake refused the usage statement (error ${code}: an object is missing or not authorised; grant the SNOWFLAKE.USAGE_VIEWER database role and USAGE on [cost.snowflake] warehouse)`
      : `Snowflake refused the usage statement (error ${code})`,
} as const;

const CALL: SnowflakeCall = {
  serviceId: SNOWFLAKE_USAGE_SERVICE_ID,
  limiter: "snowflake_usage",
  noun: "usage",
  gaps: { access: SNOWFLAKE_USAGE_GAPS.access, refused: SNOWFLAKE_USAGE_GAPS.refused },
};

const DAY_OF = "TO_CHAR(CONVERT_TIMEZONE('UTC', START_TIME), 'YYYY-MM-DD')";
const WINDOW = "START_TIME >= TO_TIMESTAMP_LTZ(?) AND START_TIME < TO_TIMESTAMP_LTZ(?)";
/** A JSON query tag's string field, NULL when the tag is not a JSON object or lacks it. */
const tagField = (k: string): string => `NULLIF(tag_json:${k}::STRING, '')`;

/**
 * The month's statement (no interpolation: the window is four TEXT bindings, from/to twice). `keyed` derives the
 * attribution in order: dbt model, Airflow task, plain query tag (first 100 characters), user, none. Idle per
 * (day, warehouse) is the metered compute minus the attributed compute, never below 0, from the metering side so a
 * warehouse with no attributed query is wholly idle; cloud services (`WAREHOUSE_ID = 0`) are excluded.
 */
export function snowflakeUsageSql(): string {
  return `WITH q AS (
  SELECT ${DAY_OF} AS charge_day, COALESCE(WAREHOUSE_NAME, '') AS warehouse,
    COALESCE(CREDITS_ATTRIBUTED_COMPUTE, 0) AS compute_n,
    COALESCE(CREDITS_ATTRIBUTED_COMPUTE, 0) + COALESCE(CREDITS_USED_QUERY_ACCELERATION, 0) AS credits_n,
    TRY_PARSE_JSON(QUERY_TAG) AS tag_json, NULLIF(TRIM(QUERY_TAG), '') AS tag_text,
    NULLIF(USER_NAME, '') AS user_key
  FROM SNOWFLAKE.ACCOUNT_USAGE.QUERY_ATTRIBUTION_HISTORY
  WHERE ${WINDOW}
),
keyed AS (
  SELECT charge_day, warehouse, compute_n, credits_n,
    CASE
      WHEN ${tagField("node_id")} IS NOT NULL THEN 'dbt:' || ${tagField("node_id")}
      WHEN ${tagField("dag_id")} IS NOT NULL AND ${tagField("task_id")} IS NOT NULL
        THEN 'airflow:' || ${tagField("dag_id")} || '/' || ${tagField("task_id")}
      WHEN tag_text IS NOT NULL THEN 'tag:' || LEFT(tag_text, 100)
      WHEN user_key IS NOT NULL THEN 'user:' || user_key
      ELSE ''
    END AS attribution,
    CASE
      WHEN ${tagField("node_id")} IS NOT NULL THEN 'dbt'
      WHEN ${tagField("dag_id")} IS NOT NULL AND ${tagField("task_id")} IS NOT NULL THEN 'airflow'
      WHEN tag_text IS NOT NULL THEN 'tag'
      WHEN user_key IS NOT NULL THEN 'user'
      ELSE 'none'
    END AS attribution_kind
  FROM q
),
attributed AS (
  SELECT charge_day, warehouse, SUM(compute_n) AS compute_sum FROM keyed GROUP BY charge_day, warehouse
),
m AS (
  SELECT ${DAY_OF} AS charge_day, WAREHOUSE_NAME AS warehouse, SUM(CREDITS_USED_COMPUTE) AS metered
  FROM SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY
  WHERE ${WINDOW} AND WAREHOUSE_ID != 0
  GROUP BY 1, 2
)
SELECT charge_day, warehouse, attribution, attribution_kind, TO_VARCHAR(SUM(credits_n)) AS credits
FROM keyed
GROUP BY charge_day, warehouse, attribution, attribution_kind
UNION ALL
SELECT m.charge_day, m.warehouse, 'warehouse-idle:' || m.warehouse, 'idle',
  TO_VARCHAR(GREATEST(m.metered - COALESCE(a.compute_sum, 0), 0))
FROM m LEFT JOIN attributed a ON a.charge_day = m.charge_day AND a.warehouse = m.warehouse
WHERE m.metered - COALESCE(a.compute_sum, 0) > 0`;
}

/** The window's end (exclusive): today's 00:00 UTC for the current month (no half-attributed day), else the next month. */
export function snowflakeUsageEndDay(month: string, nowMs: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const nextMonth = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  const today = new Date(nowMs).toISOString().slice(0, 10);
  // `YYYY-MM-DD` strings order as dates.
  return today.localeCompare(nextMonth) < 0 ? today : nextMonth;
}

export type SnowflakeUsageSyncableOptions = {
  /** `[cost.snowflake]`, read at every run; null when the cost config could not be read (the cursor is kept whole). */
  readonly snowflake: () => NimbusCostSnowflakeConfig | null;
  /** Test seams. */
  readonly now?: () => number;
  readonly fetch?: SnowflakeDeps["fetch"];
  readonly sleep?: SnowflakeDeps["sleep"];
  readonly requestId?: SnowflakeDeps["requestId"];
};

type MonthDeps = {
  readonly ctx: SyncContext;
  readonly deps: SnowflakeDeps;
  readonly host: string;
  readonly jwt: string;
  readonly cfg: NimbusCostSnowflakeConfig & { readonly warehouse: string };
  readonly nowMs: number;
  readonly today: string;
  readonly failedScan: Record<string, Record<string, string>>;
};

/** A failure after Snowflake accepted the statement: always a gap naming the next (credit-using) attempt. */
function failedScanGap(r: SnowflakeFail, month: string, today: string): CostMonthOutcome {
  const next = nextScanDay(today, month, today);
  const why =
    r.kind === "retry"
      ? `a Snowflake request failed after the ${month} statement started`
      : r.reason;
  return {
    kind: "month_gap",
    reason: `${why}; the next statement (which uses warehouse credits) runs on ${next}`,
  };
}

/** One account's month: the statement, the mapped lines, the write; a failed scan is recorded for the back-off. */
async function syncMonth(m: MonthDeps, account: string, month: string): Promise<CostMonthOutcome> {
  const failed = m.failedScan[account] ?? {};
  m.failedScan[account] = failed;
  const failedDay = own(failed, month);
  if (!scanDue(failedDay, month, m.today)) {
    return {
      kind: "month_gap",
      reason: `the ${month} usage statement failed on ${failedDay as string}; the next one runs on ${nextScanDay(failedDay as string, month, m.today)}`,
    };
  }
  const end = snowflakeUsageEndDay(month, m.nowMs);
  if (end <= `${month}-01`) return { kind: "ok", lines: 0, bytes: 0 };
  const from = `${month}-01T00:00:00Z`;
  const to = `${end}T00:00:00Z`;
  const scanned = (r: SnowflakeFail): CostMonthOutcome => {
    failed[month] = m.today;
    return failedScanGap(r, month, m.today);
  };
  const q = await runSnowflakeStatement(m.ctx, m.deps, CALL, {
    host: m.host,
    jwt: m.jwt,
    statement: snowflakeUsageSql(),
    bindings: [from, to, from, to],
    warehouse: m.cfg.warehouse,
    ...(m.cfg.role === null ? {} : { role: m.cfg.role }),
    columns: SF_USAGE_COLUMNS,
    label: month,
  });
  if (q.kind !== "ok") return q.scanned === true ? scanned(q) : q;
  const mapped = snowflakeUsageLines(q.rows as SfUsageRow[], account, month);
  if (mapped.skipped > 0) {
    return scanned({
      kind: "month_gap",
      reason: `${String(mapped.skipped)} ${mapped.skipped === 1 ? "row" : "rows"} of the ${month} usage result could not be read; that month was not updated`,
    });
  }
  try {
    m.ctx.replaceCostLinesForMonth(
      { provider: SNOWFLAKE_USAGE_PROVIDER, billingAccountId: account, month },
      mapped.lines,
    );
  } catch (e) {
    m.ctx.logger.warn(
      { serviceId: SNOWFLAKE_USAGE_SERVICE_ID, month, err: e instanceof Error ? e.name : "error" },
      "snowflake_usage sync: the lines were refused; retrying next run",
    );
    return { kind: "retry" };
  }
  delete failed[month];
  return { kind: "ok", lines: mapped.lines.length, bytes: 0 };
}

export function createSnowflakeUsageSyncable(options: SnowflakeUsageSyncableOptions): Syncable {
  return {
    serviceId: SNOWFLAKE_USAGE_SERVICE_ID,
    defaultIntervalMs: DAY_MS,
    initialSyncDepthDays: 62,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      const cfg = options.snowflake();
      const warehouse = cfg?.warehouse ?? null;
      if (cfg === null || warehouse === null) {
        const empty = { gaps: {}, synced: {}, pending: {} };
        return syncPassCursorSuccess(t0, 0, cursor ?? encodeCostSyncCursor(PREFIX, empty), 0);
      }
      const prev = decodeCostSyncCursor(PREFIX, cursor);
      const [account, user, key] = await Promise.all([
        ctx.getSharedSecret("snowflake", "account"),
        ctx.getSharedSecret("snowflake", "user"),
        ctx.getSharedSecret("snowflake", "private_key"),
      ]);
      const acct = account?.trim() ?? "";
      if (acct === "" || (user?.trim() ?? "") === "" || (key?.trim() ?? "") === "") {
        return syncPassCursorSuccess(t0, 0, cursor ?? encodeCostSyncCursor(PREFIX, prev), 0);
      }
      const keep = <T>(m: Readonly<Record<string, T>>): Record<string, T> => {
        const v = own(m, acct);
        return v === undefined ? {} : { [acct]: v };
      };
      const idle = (gap: string): SyncResult =>
        syncPassCursorSuccess(
          t0,
          0,
          encodeCostSyncCursor(PREFIX, {
            gaps: { [acct]: gap },
            synced: keep(prev.synced),
            pending: keep(prev.pending),
            failedScan: keep(prev.failedScan ?? {}),
          }),
          0,
        );
      const host = snowflakeHost(acct);
      if (host === null) return idle(SNOWFLAKE_USAGE_GAPS.badAccount);
      const nowMs = (options.now ?? Date.now)();
      let jwt: string;
      try {
        jwt = mintSnowflakeJwt({
          account: acct,
          user: user ?? "",
          privateKeyPem: key ?? "",
          nowMs,
        });
      } catch {
        return idle(SNOWFLAKE_USAGE_GAPS.key);
      }
      const m: MonthDeps = {
        ctx,
        deps: {
          fetch: options.fetch ?? ((url, init) => fetchSameOriginOnly(url, init)),
          sleep: options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
          requestId: options.requestId ?? randomUUID,
        },
        host,
        jwt,
        // The SQL API's warehouse and role fields are case-sensitive, and an unquoted identifier (the only kind
        // `[cost.snowflake]` accepts) is stored uppercase.
        cfg: { ...cfg, warehouse: warehouse.toUpperCase(), role: cfg.role?.toUpperCase() ?? null },
        nowMs,
        today: new Date(nowMs).toISOString().slice(0, 10),
        failedScan: keep(prev.failedScan ?? {}),
      };
      const run = await runCostAccounts(prev, [acct], nowMs, (a, month) => syncMonth(m, a, month));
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
