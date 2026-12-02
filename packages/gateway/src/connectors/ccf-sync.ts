// Phase 8 S5a-1: a self-hosted Cloud Carbon Footprint (CCF) instance's estimates as a local carbon series (service
// `cloud_carbon_footprint`, gateway-only, daily). CCF has no auth: the Vault holds only its base URL.
//
// Per run (`runCostAccounts` over the one fixed scope `cloud_carbon_footprint`, so the months are
// `requiredCostMonths`'s), per month: `GET <base>/api/footprint?start=<YYYY-MM-01>&end=<END>&groupBy=day&
// ignoreCache=false`, where both days are inclusive and END is the month's last day, or today for the current month.
// Every request goes through `fetchSameOriginOnly` with a deadline (CCF may compute on a cache miss) and a capped
// body. The answer is mapped whole by `finops/carbon-lines.ts` (fail closed); each provider's lines for the month are
// replaced through `replaceCostLinesForMonth` (D24), and a provider the STORE holds for the month but absent now is
// written `[]`, so a cursor reset never leaves stale lines.
//
// No gap, log line or error carries the base URL or a reply body. Stated bound: CCF's response schema is documented
// only by its source and examples, so parsing fails closed.
import { CCF_SCOPE, CCF_SOURCE, ccfCarbonLines } from "../finops/carbon-lines.ts";
import {
  COST_SYNC_CURSOR_PREFIXES,
  decodeCostSyncCursor,
  encodeCostSyncCursor,
} from "../finops/cost-source-gaps.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import { aiCostEndDay } from "./ai-cost-sync.ts";
import { type CostMonthOutcome, runCostAccounts } from "./cost-month-sync.ts";
import { safeBase } from "./safe-base-url.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";

const PREFIX = COST_SYNC_CURSOR_PREFIXES.cloud_carbon_footprint;
const DAY_MS = 86_400_000;
const REQUEST_TIMEOUT_MS = 120_000;
export const CCF_MAX_BODY_BYTES = 32 * 1024 * 1024;

export const CCF_GAPS = {
  base: "the stored Cloud Carbon Footprint address is not usable (https, or http only to this machine); run nimbus connector auth cloud_carbon_footprint again",
  partial: (month: string) => `CCF reported partial data for ${month}`,
  refused: (status: number) => `CCF refused the footprint request (HTTP ${String(status)})`,
  unreachable:
    "CCF could not be reached (the request failed, timed out or was redirected off its address); retrying next run",
  empty: (month: string) =>
    `CCF returned no estimates for ${month} although Nimbus holds some; the stored month was kept`,
  unreadable: (month: string) =>
    `CCF's ${month} footprint could not be read; that month was not updated`,
  tooLarge: (month: string) =>
    `CCF's ${month} footprint reply was too large to read; that month was not updated`,
} as const;

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export type CcfSyncOptions = {
  readonly now?: () => number;
  readonly fetch?: FetchFn;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
};

type Run = {
  readonly ctx: SyncContext;
  readonly fetchFn: FetchFn;
  readonly root: string;
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
};

/** The body as text, or `null` once it passes the cap (read in chunks, never buffered unbounded). */
async function readCapped(res: Response, max: number): Promise<string | null> {
  const reader = res.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read(); // NOSONAR S9382: chunks arrive in order
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

const lastDayOf = (month: string, nowMs: number): string =>
  new Date(Date.parse(`${aiCostEndDay(month, nowMs)}T00:00:00Z`) - DAY_MS)
    .toISOString()
    .slice(0, 10);

/** The month's footprint answer as parsed JSON, or the outcome that stops it. */
async function footprint(run: Run, month: string, nowMs: number): Promise<unknown> {
  const q = new URLSearchParams({
    start: `${month}-01`,
    end: lastDayOf(month, nowMs),
    groupBy: "day",
    ignoreCache: "false",
  });
  let res: Response;
  try {
    res = await fetchSameOriginOnly(
      `${run.root}/api/footprint?${q.toString()}`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(run.timeoutMs),
      },
      run.fetchFn,
    );
  } catch (e) {
    // A thrown fetch (host down, TLS, the deadline, a redirect off the origin) is a stated gap, so an owner-typed
    // address that stopped answering is never a silent retry. Only the error's name is logged: its message can carry the URL.
    run.ctx.logger.warn(
      { serviceId: CCF_SOURCE, month, err: e instanceof Error ? e.name : "unknown" },
      "CCF carbon sync: the footprint request failed",
    );
    return { kind: "gap", reason: CCF_GAPS.unreachable } satisfies CostMonthOutcome;
  }
  if (res.status === 416)
    return { kind: "month_gap", reason: CCF_GAPS.partial(month) } satisfies CostMonthOutcome;
  if (res.status === 429 || res.status >= 500) return { kind: "retry" } satisfies CostMonthOutcome;
  if (!res.ok)
    // A month, not the account: one refused month (e.g. a one-day window) must not stop the other.
    return { kind: "month_gap", reason: CCF_GAPS.refused(res.status) } satisfies CostMonthOutcome;
  let text: string | null;
  try {
    text = await readCapped(res, run.maxBodyBytes);
  } catch {
    return { kind: "retry" } satisfies CostMonthOutcome;
  }
  if (text === null)
    return { kind: "month_gap", reason: CCF_GAPS.tooLarge(month) } satisfies CostMonthOutcome;
  try {
    return { kind: "body", value: JSON.parse(text) as unknown, bytes: text.length };
  } catch {
    return { kind: "month_gap", reason: CCF_GAPS.unreadable(month) } satisfies CostMonthOutcome;
  }
}

async function syncMonth(run: Run, month: string, nowMs: number): Promise<CostMonthOutcome> {
  const got = (await footprint(run, month, nowMs)) as
    | CostMonthOutcome
    | { kind: "body"; value: unknown; bytes: number };
  if (got.kind !== "body") return got;
  const mapped = ccfCarbonLines(got.value, month);
  if (!mapped.ok) return { kind: "month_gap", reason: CCF_GAPS.unreadable(month) };
  const stored = run.ctx.readOwnCostProvidersForMonth({ billingAccountId: CCF_SCOPE, month });
  // Fail closed: an empty answer (a cold or restarted CCF) never erases a month the store holds.
  if (mapped.byProvider.size === 0 && stored.length > 0) {
    return { kind: "month_gap", reason: CCF_GAPS.empty(month) };
  }
  const targets = [...new Set([...mapped.byProvider.keys(), ...stored])].sort(codeUnitCompare);
  let lines = 0;
  let failed = false;
  for (const provider of targets) {
    const list = mapped.byProvider.get(provider) ?? [];
    try {
      run.ctx.replaceCostLinesForMonth({ provider, billingAccountId: CCF_SCOPE, month }, list);
      lines += list.length;
    } catch (e) {
      failed = true;
      run.ctx.logger.warn(
        { serviceId: CCF_SOURCE, month, provider, err: e instanceof Error ? e.message : String(e) },
        "CCF carbon sync: the lines were refused; retrying next run",
      );
    }
  }
  return failed ? { kind: "retry" } : { kind: "ok", lines, bytes: got.bytes };
}

export function createCcfSyncable(options: CcfSyncOptions = {}): Syncable {
  const fetchFn = options.fetch ?? (globalThis.fetch as FetchFn);
  return {
    serviceId: CCF_SOURCE,
    defaultIntervalMs: DAY_MS,
    initialSyncDepthDays: 62,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      const prev = decodeCostSyncCursor(PREFIX, cursor);
      const raw = ((await ctx.getSecret("base_url")) ?? "").trim();
      if (raw === "") return syncPassCursorSuccess(t0, 0, encodeCostSyncCursor(PREFIX, prev), 0);
      const base = safeBase(raw);
      if (base === null) {
        const next = { ...prev, gaps: { [CCF_SCOPE]: CCF_GAPS.base } };
        return syncPassCursorSuccess(t0, 0, encodeCostSyncCursor(PREFIX, next), 0);
      }
      const run: Run = {
        ctx,
        fetchFn,
        root: base.root,
        timeoutMs: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
        maxBodyBytes: options.maxBodyBytes ?? CCF_MAX_BODY_BYTES,
      };
      const nowMs = (options.now ?? Date.now)();
      const result = await runCostAccounts(prev, [CCF_SCOPE], nowMs, (_scope, month) =>
        syncMonth(run, month, nowMs),
      );
      return syncPassCursorSuccess(
        t0,
        result.bytes,
        encodeCostSyncCursor(PREFIX, result.cursor),
        result.lines,
      );
    },
  };
}
