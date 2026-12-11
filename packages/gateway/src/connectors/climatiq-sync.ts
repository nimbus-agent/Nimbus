// Phase 8 S5a-2: Climatiq as a calculator over the owner's own spend (owner ruling 2026-12-01). Service `climatiq`,
// gateway-only, daily; Vault key `climatiq.api_key`.
//
// Per run (`runCostAccounts` over the one scope `climatiq`): only CLOSED months are sent; the open month is pending.
// Per closed month, the spend comes from `readCostViewSpendForMonth` (the cost views' rules, so no bill is counted
// twice), grouped per (provider, service, currency) by `finops/climatiq-lines.ts`. Its input hash (the spend rows and
// the `[cost.climatiq]` values) is compared with the cursor's: an unchanged input is never sent (and billed) again,
// and a failed one keeps its gap until the input changes. Then one `POST /procurement/v1/spend/batch` per 100 items
// through `fetchSameOriginOnly`, every item must answer a finite kg (or t) figure, and each provider's lines are
// replaced through `replaceCostLinesForMonth` (D24). Outbound: aggregated money per group, the year and the country.
// No key, account, resource, tag or reply body reaches a gap, log or cursor. No factor is derived or kept.
import { createHash } from "node:crypto";

import {
  DEFAULT_COST_CLIMATIQ_CONFIG,
  type NimbusCostClimatiqConfig,
} from "../config/cost-climatiq-toml.ts";
import {
  CLIMATIQ_SCOPE,
  CLIMATIQ_SOURCE,
  type ClimatiqGroup,
  type ClimatiqResult,
  climatiqGroups,
  climatiqLines,
} from "../finops/climatiq-lines.ts";
import {
  COST_SYNC_CURSOR_PREFIXES,
  type CostSyncCursor,
  decodeCostSyncCursor,
  encodeCostSyncCursor,
  type InputHashEntry,
} from "../finops/cost-source-gaps.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import { type CostMonthOutcome, RESTATEMENT_DAYS, runCostAccounts } from "./cost-month-sync.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";

const PREFIX = COST_SYNC_CURSOR_PREFIXES.climatiq;
const DAY_MS = 86_400_000;
const REQUEST_TIMEOUT_MS = 120_000;
const BATCH_URL = "https://api.climatiq.io/procurement/v1/spend/batch";
export const CLIMATIQ_BATCH_SIZE = 100;
const ERROR_CODE_RE = /^[a-z0-9_]{1,64}$/;

export const CLIMATIQ_GAPS = {
  access: "Climatiq refused the API key; check it and run nimbus connector auth climatiq again",
  quota: "the Climatiq plan's call quota is used up; estimates resume when it renews",
  config: (message: string) =>
    `nimbus.toml [cost] has an error (${message.slice(0, 200)}); fix it before Climatiq estimates are sent`,
  tooMany: (month: string, n: number, max: number) =>
    `${month} has ${String(n)} service groups, more than [cost.climatiq] max_items (${String(max)}); that month was not estimated`,
  noFactor: (activity: string, region: string) =>
    `Climatiq has no emission factor for ${activity} in ${region}`,
  refused: (code: string) => `Climatiq refused an item (${code}); that month was not estimated`,
  unit: (month: string) =>
    `Climatiq answered ${month} in a unit other than kg or t; that month was not estimated`,
  unreadable: (month: string) =>
    `Climatiq's ${month} answer could not be read; that month was not updated`,
  skipped: (month: string, n: number) =>
    `${String(n)} service groups had no positive spend in ${month} and were not estimated`,
} as const;

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export type ClimatiqSyncOptions = {
  readonly now?: () => number;
  readonly fetch?: FetchFn;
  readonly timeoutMs?: number;
  /** `[cost.climatiq]`, read at every run; null means the cost config could not be read (the defaults apply). */
  readonly config?: () => NimbusCostClimatiqConfig | null;
};

type Run = {
  readonly ctx: SyncContext;
  readonly fetchFn: FetchFn;
  readonly key: string;
  readonly cfg: NimbusCostClimatiqConfig;
  readonly timeoutMs: number;
  /** month -> the input last sent and the gap it produced; updated as months finish or fail for good. */
  readonly inputHash: Record<string, InputHashEntry>;
};

/** One batch's estimates, or the outcome that stops the month (`record`: a non-transient failure, hashed). */
type BatchOutcome =
  | { readonly kind: "results"; readonly results: ClimatiqResult[] }
  | { readonly kind: "stop"; readonly outcome: CostMonthOutcome; readonly record?: string };

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function errorCodeOf(v: unknown): string {
  const code = isObj(v) ? v["error_code"] : undefined;
  return typeof code === "string" && ERROR_CODE_RE.test(code) ? code : "unknown";
}

function itemBody(
  g: ClimatiqGroup,
  month: string,
  cfg: NimbusCostClimatiqConfig,
): Record<string, unknown> {
  return {
    activity: { activity_id: cfg.activityId },
    spend_year: Number(month.slice(0, 4)),
    spend_region: cfg.region,
    money: g.money,
    money_unit: g.currency.toLowerCase(),
  };
}

/** One item's Result, or the reason it is not one. */
function resultOf(
  v: unknown,
  month: string,
  cfg: NimbusCostClimatiqConfig,
): ClimatiqResult | string {
  if (isObj(v) && v["error"] !== undefined) {
    const code = errorCodeOf(v);
    return code === "no_emission_factors_found"
      ? CLIMATIQ_GAPS.noFactor(cfg.activityId, cfg.region)
      : CLIMATIQ_GAPS.refused(code);
  }
  const est = isObj(v) && isObj(v["estimate"]) ? v["estimate"] : undefined;
  const co2e = est?.["co2e"];
  if (est === undefined || typeof co2e !== "number" || !Number.isFinite(co2e) || co2e < 0) {
    return CLIMATIQ_GAPS.unreadable(month);
  }
  const unit = est["co2e_unit"];
  if (unit !== "kg" && unit !== "t") return CLIMATIQ_GAPS.unit(month);
  const method = est["co2e_calculation_method"];
  const factor = isObj(est["emission_factor"]) ? est["emission_factor"]["id"] : undefined;
  return {
    kg: unit === "t" ? co2e * 1000 : co2e,
    method: typeof method === "string" ? method.slice(0, 64) : "unknown",
    factor: typeof factor === "string" ? factor.slice(0, 128) : "unknown",
  };
}

const stopRetry: BatchOutcome = { kind: "stop", outcome: { kind: "retry" } };

const recordedGap = (reason: string): BatchOutcome => ({
  kind: "stop",
  outcome: { kind: "month_gap", reason },
  record: reason,
});

async function sendBatch(run: Run, items: Record<string, unknown>[]): Promise<Response | null> {
  try {
    return await fetchSameOriginOnly(
      BATCH_URL,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${run.key}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(items),
        signal: AbortSignal.timeout(run.timeoutMs),
      },
      run.fetchFn,
    );
  } catch {
    return null;
  }
}

/** The body is read apart from the request: `unreadable` is true only for a 200 whose body could not be read. */
async function readBatchBody(res: Response): Promise<{ body: unknown; unreadable: boolean }> {
  try {
    const readable = res.ok || res.status === 400 || res.status === 422 || res.status === 429;
    return { body: readable ? ((await res.json()) as unknown) : undefined, unreadable: false };
  } catch {
    return { body: undefined, unreadable: res.ok };
  }
}

/** The 429 outcome: a quota gap, or a back-off and retry. */
function rateLimited(run: Run, res: Response, body: unknown): BatchOutcome {
  if (errorCodeOf(body) === "quota_exceeded") {
    return { kind: "stop", outcome: { kind: "gap", reason: CLIMATIQ_GAPS.quota } };
  }
  const sec = Number.parseInt(res.headers.get("retry-after") ?? "60", 10);
  run.ctx.rateLimiter.penalise(
    CLIMATIQ_SOURCE,
    Number.isFinite(sec) && sec > 0 ? sec * 1000 : 60_000,
  );
  return stopRetry;
}

/** The outcome of a non-2xx answer other than 401/403/429. Only a refused input (400, 422) is recorded. */
function failedStatus(res: Response, body: unknown): BatchOutcome {
  if (res.status >= 500 || (res.status !== 400 && res.status !== 422)) return stopRetry;
  return recordedGap(CLIMATIQ_GAPS.refused(errorCodeOf(body)));
}

function readResults(run: Run, body: unknown, month: string, count: number): BatchOutcome {
  const list = isObj(body) ? body["results"] : undefined;
  if (!Array.isArray(list) || list.length !== count) {
    return recordedGap(CLIMATIQ_GAPS.unreadable(month));
  }
  const results: ClimatiqResult[] = [];
  for (const v of list) {
    const r = resultOf(v, month, run.cfg);
    if (typeof r === "string") return recordedGap(r);
    results.push(r);
  }
  return { kind: "results", results };
}

async function postBatch(
  run: Run,
  items: Record<string, unknown>[],
  month: string,
): Promise<BatchOutcome> {
  await run.ctx.rateLimiter.acquire(CLIMATIQ_SOURCE);
  const res = await sendBatch(run, items);
  if (res === null) return stopRetry;
  // A 200 is already billed, so one that cannot be read is a recorded gap (never re-sent for the same input),
  // and an unreadable 429 still backs off.
  const { body, unreadable } = await readBatchBody(res);
  if (unreadable) return recordedGap(CLIMATIQ_GAPS.unreadable(month));
  if (res.status === 401 || res.status === 403) {
    return { kind: "stop", outcome: { kind: "gap", reason: CLIMATIQ_GAPS.access } };
  }
  if (res.status === 429) return rateLimited(run, res, body);
  if (!res.ok) return failedStatus(res, body);
  return readResults(run, body, month, items.length);
}

const currentMonth = (nowMs: number): string => new Date(nowMs).toISOString().slice(0, 7);

function hashInput(rows: unknown, cfg: NimbusCostClimatiqConfig): string {
  return createHash("sha256")
    .update(JSON.stringify({ rows, a: cfg.activityId, r: cfg.region, m: cfg.maxItems }))
    .digest("hex");
}

/** Replaces each provider's lines (a provider the store holds and the input no longer has is cleared). */
function writeLines(run: Run, month: string, byProvider: Map<string, unknown[]>): boolean {
  const stored = run.ctx.readOwnCostProvidersForMonth({ billingAccountId: CLIMATIQ_SCOPE, month });
  const targets = [...new Set([...byProvider.keys(), ...stored])].sort(codeUnitCompare);
  let ok = true;
  for (const provider of targets) {
    try {
      run.ctx.replaceCostLinesForMonth(
        { provider, billingAccountId: CLIMATIQ_SCOPE, month },
        (byProvider.get(provider) ?? []) as Parameters<SyncContext["replaceCostLinesForMonth"]>[1],
      );
    } catch (e) {
      ok = false;
      run.ctx.logger.warn(
        {
          serviceId: CLIMATIQ_SOURCE,
          month,
          provider,
          err: e instanceof Error ? e.name : "unknown",
        },
        "Climatiq carbon sync: the lines were refused; retrying next run",
      );
    }
  }
  return ok;
}

/** True until the month after `month` is past its restatement days (the other cost syncs may still restate it). */
function stillRestating(month: string, nowMs: number): boolean {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return nowMs < Date.UTC(y, m, RESTATEMENT_DAYS + 1);
}

const toPartial = (results: readonly ClimatiqResult[]): (readonly [number, string, string])[] =>
  results.map((r) => [r.kg, r.method, r.factor] as const);

const fromPartial = (partial: InputHashEntry["partial"]): ClimatiqResult[] =>
  (partial ?? []).map(([kg, method, factor]) => ({ kg, method, factor }));

/** Asks Climatiq for every group after the Results already held; keeps what was answered on a stop. */
async function estimate(
  run: Run,
  month: string,
  hash: string,
  groups: readonly ClimatiqGroup[],
  held: ClimatiqResult[],
): Promise<ClimatiqResult[] | CostMonthOutcome> {
  const results = [...held];
  for (let i = results.length; i < groups.length; i += CLIMATIQ_BATCH_SIZE) {
    const batch = groups.slice(i, i + CLIMATIQ_BATCH_SIZE).map((g) => itemBody(g, month, run.cfg));
    const out = await postBatch(run, batch, month); // NOSONAR S9382: batches in order, one request at a time
    if (out.kind === "stop") {
      if (out.record !== undefined) run.inputHash[month] = { hash, gap: out.record };
      // A transient stop keeps the batches already answered (and billed), so the next run resumes after them.
      else if (results.length > 0) run.inputHash[month] = { hash, partial: toPartial(results) };
      return out.outcome;
    }
    results.push(...out.results);
  }
  return results;
}

async function syncMonth(run: Run, month: string, nowMs: number): Promise<CostMonthOutcome> {
  if (month >= currentMonth(nowMs) || stillRestating(month, nowMs)) {
    return { kind: "ok", lines: 0, bytes: 0, pending: true };
  }
  const spend = run.ctx.readCostViewSpendForMonth(month);
  if (!spend.ok) return { kind: "gap", reason: CLIMATIQ_GAPS.config(spend.error) };
  const hash = hashInput(spend.rows, run.cfg);
  const prior = run.inputHash[month];
  const same = prior?.hash === hash;
  if (same && prior.gap !== undefined) return { kind: "month_gap", reason: prior.gap };
  if (same && prior.partial === undefined) return { kind: "ok", lines: 0, bytes: 0 };
  const { groups, skipped } = climatiqGroups(spend.rows);
  if (groups.length > run.cfg.maxItems) {
    const reason = CLIMATIQ_GAPS.tooMany(month, groups.length, run.cfg.maxItems);
    run.inputHash[month] = { hash, gap: reason };
    return { kind: "month_gap", reason };
  }
  const held = same ? fromPartial(prior.partial).slice(0, groups.length) : [];
  const results = await estimate(run, month, hash, groups, held);
  if (!Array.isArray(results)) return results;
  const byProvider = climatiqLines(groups, results, month);
  if (!writeLines(run, month, byProvider)) {
    // Every Result is held, so the next run writes them with no call.
    run.inputHash[month] = { hash, partial: toPartial(results) };
    return { kind: "retry" };
  }
  run.inputHash[month] = { hash };
  const lines = [...byProvider.values()].reduce((a, l) => a + l.length, 0);
  return skipped > 0
    ? { kind: "ok", lines, bytes: 0, note: CLIMATIQ_GAPS.skipped(month, skipped) }
    : { kind: "ok", lines, bytes: 0 };
}

export function createClimatiqSyncable(options: ClimatiqSyncOptions = {}): Syncable {
  const fetchFn = options.fetch ?? (globalThis.fetch as FetchFn);
  return {
    serviceId: CLIMATIQ_SOURCE,
    defaultIntervalMs: DAY_MS,
    initialSyncDepthDays: 62,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      const prev = decodeCostSyncCursor(PREFIX, cursor);
      const key = ((await ctx.getSecret("api_key")) ?? "").trim();
      if (key === "") return syncPassCursorSuccess(t0, 0, encodeCostSyncCursor(PREFIX, prev), 0);
      const run: Run = {
        ctx,
        fetchFn,
        key,
        cfg: options.config?.() ?? DEFAULT_COST_CLIMATIQ_CONFIG,
        timeoutMs: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
        inputHash: { ...prev.inputHash },
      };
      const nowMs = (options.now ?? Date.now)();
      const result = await runCostAccounts(prev, [CLIMATIQ_SCOPE], nowMs, (_scope, month) =>
        syncMonth(run, month, nowMs),
      );
      const next: CostSyncCursor =
        Object.keys(run.inputHash).length > 0
          ? { ...result.cursor, inputHash: run.inputHash }
          : result.cursor;
      return syncPassCursorSuccess(
        t0,
        result.bytes,
        encodeCostSyncCursor(PREFIX, next),
        result.lines,
      );
    },
  };
}
