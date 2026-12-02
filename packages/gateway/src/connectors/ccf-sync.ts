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
import { CCF_SCOPE, CCF_SOURCE, ccfCarbonLines, ccfDays } from "../finops/carbon-lines.ts";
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
/** CCF's MongoDB cache answers at most this many SERVICE estimates per request (its default `limit`). */
export const CCF_PAGE_SIZE = 50_000;
/** Pages read for one month before it is a stated gap. */
const CCF_MAX_PAGES = 40;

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
  paging: (month: string) =>
    `CCF's ${month} footprint could not be read in pages (the same page came back twice, or too many pages); that month was not updated`,
  tooLarge: (month: string) =>
    `CCF's ${month} footprint reply was too large to read; that month was not updated`,
} as const;

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export type CcfSyncOptions = {
  readonly now?: () => number;
  readonly fetch?: FetchFn;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
  readonly pageSize?: number;
};

type Run = {
  readonly ctx: SyncContext;
  readonly fetchFn: FetchFn;
  readonly root: string;
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
  readonly pageSize: number;
};

/** The body as text, or `null` once it passes the cap (read in chunks, never buffered unbounded). */
async function readCapped(
  res: Response,
  max: number,
): Promise<{ text: string; bytes: number } | null> {
  const reader = res.body?.getReader();
  if (reader === undefined) return { text: "", bytes: 0 };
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
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), bytes: total };
}

const lastDayOf = (month: string, nowMs: number): string =>
  new Date(Date.parse(`${aiCostEndDay(month, nowMs)}T00:00:00Z`) - DAY_MS)
    .toISOString()
    .slice(0, 10);

type Page = {
  readonly kind: "body";
  readonly value: unknown;
  readonly text: string;
  readonly bytes: number;
};

/** One page of the month's footprint answer, or the outcome that stops the month. */
async function footprint(
  run: Run,
  month: string,
  nowMs: number,
  skip: number,
): Promise<Page | CostMonthOutcome> {
  const q = new URLSearchParams({
    start: `${month}-01`,
    end: lastDayOf(month, nowMs),
    groupBy: "day",
    ignoreCache: "false",
    limit: String(run.pageSize),
    skip: String(skip),
  });
  await run.ctx.rateLimiter.acquire(CCF_SOURCE);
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
  if (res.status === 429) {
    const sec = Number.parseInt(res.headers.get("retry-after") ?? "60", 10);
    run.ctx.rateLimiter.penalise(CCF_SOURCE, Number.isFinite(sec) && sec > 0 ? sec * 1000 : 60_000);
    return { kind: "retry" } satisfies CostMonthOutcome;
  }
  if (res.status >= 500) return { kind: "retry" } satisfies CostMonthOutcome;
  if (!res.ok)
    // A month, not the account: one refused month (e.g. a one-day window) must not stop the other.
    return { kind: "month_gap", reason: CCF_GAPS.refused(res.status) } satisfies CostMonthOutcome;
  let read: { text: string; bytes: number } | null;
  try {
    read = await readCapped(res, run.maxBodyBytes);
  } catch {
    return { kind: "retry" } satisfies CostMonthOutcome;
  }
  if (read === null)
    return { kind: "month_gap", reason: CCF_GAPS.tooLarge(month) } satisfies CostMonthOutcome;
  try {
    return {
      kind: "body",
      value: JSON.parse(read.text) as unknown,
      text: read.text,
      bytes: read.bytes,
    };
  } catch {
    return { kind: "month_gap", reason: CCF_GAPS.unreadable(month) } satisfies CostMonthOutcome;
  }
}

/** Service estimates in one page, or `undefined` when the page is not a list of days. */
function estimatesIn(days: readonly unknown[]): number {
  let n = 0;
  for (const d of days) {
    const e =
      d !== null && typeof d === "object"
        ? (d as Record<string, unknown>)["serviceEstimates"]
        : undefined;
    if (Array.isArray(e)) n += e.length;
  }
  return n;
}

/**
 * Every page of the month: CCF's MongoDB cache answers at most `pageSize` service estimates per request (applied
 * before it groups by day, so a page can hold part of a day), so a full page asks for the next. A page past the limit
 * means CCF ignored it (no MongoDB): that answer is the whole month. A page repeated means `skip` was ignored: a gap,
 * never counted twice.
 */
async function monthDays(
  run: Run,
  month: string,
  nowMs: number,
): Promise<{ days: unknown[]; bytes: number } | CostMonthOutcome> {
  const days: unknown[] = [];
  let bytes = 0;
  let previous: string | undefined;
  for (let p = 0; p < CCF_MAX_PAGES; p += 1) {
    const got = await footprint(run, month, nowMs, p * run.pageSize); // NOSONAR S9382: pages in order, one at a time
    if (got.kind !== "body") return got;
    if (got.text === previous) return { kind: "month_gap", reason: CCF_GAPS.paging(month) };
    const pageDays = ccfDays(got.value);
    if (pageDays === undefined) return { kind: "month_gap", reason: CCF_GAPS.unreadable(month) };
    days.push(...pageDays);
    bytes += got.bytes;
    if (estimatesIn(pageDays) !== run.pageSize) return { days, bytes };
    previous = got.text;
  }
  return { kind: "month_gap", reason: CCF_GAPS.paging(month) };
}

async function syncMonth(run: Run, month: string, nowMs: number): Promise<CostMonthOutcome> {
  const got = await monthDays(run, month, nowMs);
  if (!("days" in got)) return got;
  const mapped = ccfCarbonLines(got.days, month);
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
        pageSize: options.pageSize ?? CCF_PAGE_SIZE,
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
