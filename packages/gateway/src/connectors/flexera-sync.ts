// Phase 8 S5a-4b: Flexera One's cost data as cost lines (service `flexera`, gateway-only, daily).
//
// Per run (`runCostAccounts` over the one org): exchange the refresh token, read the org's currency
// (`settings/currency_code`) and its top-level billing centres (`billing_centers?view=allocation_table`), once,
// lazily, so a retry keeps the cursor's earlier gaps; then per month `POST costs/aggregated` (vendor,
// vendor_account, vendor_account_name, service; the two unblended metrics; daily; limit 100000). A reply at the limit
// may be cut short, so that month is read again in weekly windows; a week still at the limit is a month gap. Every
// request goes through `fetchSameOriginOnly` to the region's fixed hosts with a deadline. The rows are mapped whole by
// `finops/flexera-lines.ts` and each provider's lines for the month are replaced through `replaceCostLinesForMonth`
// (D24); a provider the STORE holds for the month and absent now is written `[]` (restatement), so a cursor reset never
// leaves stale lines. Stated bound: documentation-verified only.
import {
  COST_SYNC_CURSOR_PREFIXES,
  decodeCostSyncCursor,
  encodeCostSyncCursor,
} from "../finops/cost-source-gaps.ts";
import { FLEXERA_ROW_LIMIT, mapFlexeraRows } from "../finops/flexera-lines.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import {
  exchangeFlexeraToken,
  FLEXERA_ORG_ID_RE,
  FLEXERA_REFRESH_REFUSED,
  type FlexeraRegion,
  flexeraApiOrigin,
  parseFlexeraRegion,
} from "./_lib/flexera-token.ts";
import { aiCostEndDay } from "./ai-cost-sync.ts";
import { type CostMonthOutcome, runCostAccounts } from "./cost-month-sync.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";

const PREFIX = COST_SYNC_CURSOR_PREFIXES.flexera;
const DAY_MS = 86_400_000;
const REQUEST_TIMEOUT_MS = 120_000;
const ISO_CURRENCY = /^[A-Z]{3}$/;
const WEEK_DAYS = 7;

export const FLEXERA_GAPS = {
  access:
    "Flexera refused the request; check the user's Flexera One roles and run nimbus connector auth flexera again",
  refresh: FLEXERA_REFRESH_REFUSED,
  tokenUnreadable: "Flexera's login reply could not be read; check the region (--region us|eu|au)",
  settings:
    "the stored Flexera org id or region is not valid; run nimbus connector auth flexera again",
  currency: "Flexera did not report the org's currency, so no cost could be priced",
  centers: "Flexera reported no top-level billing centre for this org",
  refused: (status: number) => `Flexera refused the cost request (HTTP ${String(status)})`,
  unreadable: (month: string) =>
    `Flexera's ${month} cost reply could not be read; that month was not updated`,
  limit: (month: string) =>
    `Flexera returned ${String(FLEXERA_ROW_LIMIT)} rows for a week of ${month}, the request's limit, so it may be cut short; that month was not updated`,
} as const;

export type FlexeraSyncOptions = {
  readonly now?: () => number;
  readonly fetch?: typeof fetchSameOriginOnly;
  readonly timeoutMs?: number;
};

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

interface Ready {
  readonly kind: "ready";
  readonly token: string;
  readonly currency: string;
  readonly centers: readonly string[];
}

interface Run {
  readonly ctx: SyncContext;
  readonly fetchFn: FetchFn;
  readonly region: FlexeraRegion;
  readonly orgId: string;
  readonly timeoutMs: number;
}

type ApiReply =
  | { kind: "json"; value: unknown }
  | { kind: "status"; status: number }
  | { kind: "unreadable" }
  | { kind: "retry" };

/** A JSON request to the region's API host; a failed request, 429 or 5xx is a retry, never a gap. */
async function api(
  run: Run,
  token: string,
  path: string,
  version: string,
  body?: unknown,
): Promise<ApiReply> {
  await run.ctx.rateLimiter.acquire("flexera");
  let res: Response;
  let text: string;
  try {
    res = await fetchSameOriginOnly(
      `${flexeraApiOrigin(run.region)}${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Api-Version": version,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(run.timeoutMs),
      },
      run.fetchFn,
    );
    text = await res.text();
  } catch {
    return { kind: "retry" };
  }
  if (res.status === 429) {
    const sec = Number.parseInt(res.headers.get("retry-after") ?? "60", 10);
    run.ctx.rateLimiter.penalise("flexera", Number.isFinite(sec) && sec > 0 ? sec * 1000 : 60_000);
    return { kind: "retry" };
  }
  if (res.status >= 500) return { kind: "retry" };
  if (!res.ok) return { kind: "status", status: res.status };
  try {
    return { kind: "json", value: JSON.parse(text) };
  } catch {
    return { kind: "unreadable" };
  }
}

const statusGap = (status: number): CostMonthOutcome =>
  status === 401 || status === 403
    ? { kind: "gap", reason: FLEXERA_GAPS.access }
    : { kind: "gap", reason: FLEXERA_GAPS.refused(status) };

const field = (v: unknown, key: string): unknown =>
  v !== null && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined;

function topLevelCenters(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((c): c is Record<string, unknown> => c !== null && typeof c === "object")
    .filter((c) => c["parent_id"] === null || c["parent_id"] === undefined)
    .map((c) => c["id"])
    .filter((id): id is string => typeof id === "string" && id !== "");
}

/** Token, currency and top-level billing centres: the run's pre-flight, read once. */
async function preflight(run: Run, refreshToken: string): Promise<Ready | CostMonthOutcome> {
  const t = await exchangeFlexeraToken(
    run.fetchFn,
    run.region,
    refreshToken,
    AbortSignal.timeout(run.timeoutMs),
  );
  if (t.kind === "refused") return { kind: "gap", reason: FLEXERA_GAPS.refresh };
  if (t.kind === "retry") return { kind: "retry" };
  if (t.kind === "unreadable") return { kind: "gap", reason: FLEXERA_GAPS.tokenUnreadable };
  const org = encodeURIComponent(run.orgId);
  const cur = await api(
    run,
    t.accessToken,
    `/bill-analysis/orgs/${org}/settings/currency_code`,
    "0.1",
  );
  if (cur.kind === "retry") return cur;
  if (cur.kind === "status" && (cur.status === 401 || cur.status === 403))
    return statusGap(cur.status);
  const code = cur.kind === "json" ? field(cur.value, "value") : undefined;
  if (typeof code !== "string" || !ISO_CURRENCY.test(code)) {
    return { kind: "gap", reason: FLEXERA_GAPS.currency };
  }
  const bc = await api(
    run,
    t.accessToken,
    `/analytics/orgs/${org}/billing_centers?view=allocation_table`,
    "1.0",
  );
  if (bc.kind === "retry") return bc;
  if (bc.kind === "status") return statusGap(bc.status);
  const centers = bc.kind === "json" ? topLevelCenters(bc.value) : [];
  if (centers.length === 0) return { kind: "gap", reason: FLEXERA_GAPS.centers };
  return { kind: "ready", token: t.accessToken, currency: code, centers };
}

const addDays = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** The rows of one `[start, end)` window, or the outcome that stops the month. */
async function windowRows(
  run: Run,
  ready: Ready,
  month: string,
  start: string,
  end: string,
): Promise<unknown[] | CostMonthOutcome> {
  const res = await api(
    run,
    ready.token,
    `/bill-analysis/orgs/${encodeURIComponent(run.orgId)}/costs/aggregated`,
    "1.0",
    {
      dimensions: ["vendor", "vendor_account", "vendor_account_name", "service"],
      metrics: ["cost_nonamortized_unblended_adj", "cost_amortized_unblended_adj"],
      billing_center_ids: ready.centers,
      granularity: "day",
      start_at: start,
      end_at: end,
      filter: null,
      limit: FLEXERA_ROW_LIMIT,
    },
  );
  if (res.kind === "retry") return res;
  if (res.kind === "status") return statusGap(res.status);
  const rows = res.kind === "json" ? field(res.value, "rows") : undefined;
  if (!Array.isArray(rows)) return { kind: "month_gap", reason: FLEXERA_GAPS.unreadable(month) };
  return rows;
}

/** The month's rows: one request, or weekly windows when one request reaches the row limit. */
async function monthRows(
  run: Run,
  ready: Ready,
  month: string,
  end: string,
): Promise<unknown[] | CostMonthOutcome> {
  const whole = await windowRows(run, ready, month, `${month}-01`, end);
  if (!Array.isArray(whole) || whole.length < FLEXERA_ROW_LIMIT) return whole;
  const rows: unknown[] = [];
  for (let start = `${month}-01`; start < end; start = addDays(start, WEEK_DAYS)) {
    const stop = addDays(start, WEEK_DAYS) < end ? addDays(start, WEEK_DAYS) : end;
    const week = await windowRows(run, ready, month, start, stop); // NOSONAR S9382: windows are sequential, one request at a time
    if (!Array.isArray(week)) return week;
    if (week.length >= FLEXERA_ROW_LIMIT)
      return { kind: "month_gap", reason: FLEXERA_GAPS.limit(month) };
    rows.push(...week);
  }
  return rows;
}

async function syncMonth(
  run: Run,
  ready: Ready,
  month: string,
  nowMs: number,
): Promise<CostMonthOutcome> {
  const rows = await monthRows(run, ready, month, aiCostEndDay(month, nowMs));
  if (!Array.isArray(rows)) return rows;
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const mapped = mapFlexeraRows(rows, { month, today, currency: ready.currency, orgId: run.orgId });
  if (!mapped.ok) return { kind: "month_gap", reason: mapped.reason };
  const stored = run.ctx.readOwnCostProvidersForMonth({ billingAccountId: run.orgId, month });
  const targets = [...new Set([...mapped.byProvider.keys(), ...stored])].sort(codeUnitCompare);
  let lines = 0;
  let failed = false;
  for (const provider of targets) {
    const list = mapped.byProvider.get(provider) ?? [];
    try {
      run.ctx.replaceCostLinesForMonth({ provider, billingAccountId: run.orgId, month }, list);
      lines += list.length;
    } catch (e) {
      failed = true;
      run.ctx.logger.warn(
        { serviceId: "flexera", month, provider, err: e instanceof Error ? e.message : String(e) },
        "Flexera cost sync: the lines were refused; retrying next run",
      );
    }
  }
  return failed ? { kind: "retry" } : { kind: "ok", lines, bytes: 0 };
}

export function createFlexeraSyncable(options: FlexeraSyncOptions = {}): Syncable {
  const fetchFn = options.fetch ?? (globalThis.fetch as FetchFn);
  return {
    serviceId: "flexera",
    defaultIntervalMs: DAY_MS,
    initialSyncDepthDays: 62,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      const prev = decodeCostSyncCursor(PREFIX, cursor);
      const refresh = ((await ctx.getSecret("refresh_token")) ?? "").trim();
      const orgId = ((await ctx.getSecret("org_id")) ?? "").trim();
      if (refresh === "" || orgId === "") {
        return syncPassCursorSuccess(t0, 0, encodeCostSyncCursor(PREFIX, prev), 0);
      }
      const region = parseFlexeraRegion(await ctx.getSecret("region"));
      if (region === null || !FLEXERA_ORG_ID_RE.test(orgId)) {
        const next = { ...prev, gaps: { flexera: FLEXERA_GAPS.settings } };
        return syncPassCursorSuccess(t0, 0, encodeCostSyncCursor(PREFIX, next), 0);
      }
      const run: Run = {
        ctx,
        fetchFn,
        region,
        orgId,
        timeoutMs: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
      };
      const nowMs = (options.now ?? Date.now)();
      let ready: Promise<Ready | CostMonthOutcome> | undefined;
      const result = await runCostAccounts(prev, [orgId], nowMs, async (_org, month) => {
        ready ??= preflight(run, refresh);
        const pre = await ready;
        if (pre.kind !== "ready") return pre;
        return syncMonth(run, pre, month, nowMs);
      });
      return syncPassCursorSuccess(
        t0,
        result.bytes,
        encodeCostSyncCursor(PREFIX, result.cursor),
        result.lines,
      );
    },
  };
}
