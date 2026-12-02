// Phase 8 S5a-4: CloudHealth's daily AWS cost report as cost lines (service `cloudhealth`, gateway-only).
//
// One request per run: `GET /olap_reports/cost/history?interval=daily` with the time, AWS-Account and
// AWS-Service-Category dimensions and the cost measure, no time filter (CloudHealth returns its own daily window).
// The key is `cloudhealth.api_key`, sent only as a Bearer header through `fetchSameOriginOnly` to the fixed API
// origin, so a redirect never carries it elsewhere. The report is parsed and planned by `finops/cloudhealth-lines.ts`
// (fail closed); each month that plan allows is written whole through `replaceCostLinesForMonth` (D24). 401/403 is
// the access gap, 429 penalises the limiter and retries, a 5xx or a failed request retries; a stored month is never
// cleared by a bad answer. Stated bound: documentation-verified only.
import {
  CLOUDHEALTH_ACCOUNT,
  parseCloudhealthReport,
  planCloudhealthMonths,
} from "../finops/cloudhealth-lines.ts";
import {
  COST_SYNC_CURSOR_PREFIXES,
  type CostSyncCursor,
  decodeCostSyncCursor,
  encodeCostSyncCursor,
} from "../finops/cost-source-gaps.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import { own } from "./cost-month-sync.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";

export const CLOUDHEALTH_ORIGIN = "https://chapi.cloudhealthtech.com";
const PREFIX = COST_SYNC_CURSOR_PREFIXES.cloudhealth;
const DAY_MS = 86_400_000;

export const CLOUDHEALTH_GAPS = {
  access:
    "CloudHealth refused the API key; run nimbus connector auth cloudhealth --token <key> again",
  refused: (status: number) =>
    `CloudHealth refused the cost report request (HTTP ${String(status)})`,
} as const;

export function cloudhealthReportUrl(): string {
  const u = new URL(`${CLOUDHEALTH_ORIGIN}/olap_reports/cost/history`);
  u.searchParams.set("interval", "daily");
  for (const d of ["time", "AWS-Account", "AWS-Service-Category"]) {
    u.searchParams.append("dimensions[]", d);
  }
  u.searchParams.append("measures[]", "cost");
  u.searchParams.set("collapse_null_arrays", "1");
  return u.toString();
}

/** The whole request, body read included: a stalled reply is aborted and retried next run. */
const REQUEST_TIMEOUT_MS = 120_000;

export type CloudhealthSyncOptions = {
  readonly now?: () => number;
  readonly fetch?: typeof fetchSameOriginOnly;
  /** Test seam; production: 120 s. */
  readonly timeoutMs?: number;
};

type Fetched =
  | { kind: "body"; body: unknown; bytes: number }
  | { kind: "gap"; reason: string }
  | { kind: "retry" };

async function fetchReport(
  ctx: SyncContext,
  fetchFn: typeof fetchSameOriginOnly,
  key: string,
  timeoutMs: number,
): Promise<Fetched> {
  await ctx.rateLimiter.acquire("cloudhealth");
  let res: Response;
  let text: string;
  try {
    res = await fetchFn(cloudhealthReportUrl(), {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (e) {
    ctx.logger.warn(
      { serviceId: "cloudhealth", err: e instanceof Error ? e.name : "error" },
      "CloudHealth cost sync: the request failed; retrying next run",
    );
    return { kind: "retry" };
  }
  if (res.status === 429) {
    const sec = Number.parseInt(res.headers.get("retry-after") ?? "60", 10);
    ctx.rateLimiter.penalise("cloudhealth", Number.isFinite(sec) && sec > 0 ? sec * 1000 : 60_000);
    return { kind: "retry" };
  }
  if (res.status === 401 || res.status === 403)
    return { kind: "gap", reason: CLOUDHEALTH_GAPS.access };
  if (res.status >= 500 || (res.status >= 300 && res.status < 400)) return { kind: "retry" };
  if (!res.ok) return { kind: "gap", reason: CLOUDHEALTH_GAPS.refused(res.status) };
  try {
    return { kind: "body", body: JSON.parse(text), bytes: text.length };
  } catch {
    return { kind: "gap", reason: "CloudHealth's report is not JSON" };
  }
}

/** The cursor a run that read nothing leaves: the earlier gap, day and full months kept. */
function unchanged(prev: CostSyncCursor, gap?: string): CostSyncCursor {
  const day = own(prev.synced, CLOUDHEALTH_ACCOUNT);
  const earlier = own(prev.gaps, CLOUDHEALTH_ACCOUNT);
  const shown = gap ?? earlier;
  return {
    gaps: shown === undefined ? {} : { [CLOUDHEALTH_ACCOUNT]: shown },
    synced: day === undefined ? {} : { [CLOUDHEALTH_ACCOUNT]: day },
    pending: {},
    ...(prev.fullMonths === undefined ? {} : { fullMonths: prev.fullMonths }),
  };
}

export function createCloudhealthSyncable(options: CloudhealthSyncOptions = {}): Syncable {
  const fetchFn = options.fetch ?? fetchSameOriginOnly;
  return {
    serviceId: "cloudhealth",
    defaultIntervalMs: DAY_MS,
    initialSyncDepthDays: 62,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      const prev = decodeCostSyncCursor(PREFIX, cursor);
      const key = ((await ctx.getSecret("api_key")) ?? "").trim();
      if (key === "") {
        return syncPassCursorSuccess(t0, 0, encodeCostSyncCursor(PREFIX, unchanged(prev)), 0);
      }
      const fetched = await fetchReport(ctx, fetchFn, key, options.timeoutMs ?? REQUEST_TIMEOUT_MS);
      if (fetched.kind !== "body") {
        const next = unchanged(prev, fetched.kind === "gap" ? fetched.reason : undefined);
        return syncPassCursorSuccess(t0, 0, encodeCostSyncCursor(PREFIX, next), 0);
      }
      const parsed = parseCloudhealthReport(fetched.body);
      if (!parsed.ok) {
        return syncPassCursorSuccess(
          t0,
          fetched.bytes,
          encodeCostSyncCursor(PREFIX, unchanged(prev, parsed.reason)),
          0,
        );
      }
      const nowMs = (options.now ?? Date.now)();
      const today = new Date(nowMs).toISOString().slice(0, 10);
      const plan = planCloudhealthMonths({
        days: parsed.days,
        lines: parsed.lines,
        today,
        fullMonths: prev.fullMonths ?? [],
        storedFor: (month) =>
          ctx.readOwnCostLinesForMonth({
            provider: "aws",
            billingAccountId: CLOUDHEALTH_ACCOUNT,
            month,
          }),
      });
      const failed: string[] = [];
      const written = new Set<string>();
      let lines = 0;
      for (const w of plan.writes) {
        try {
          ctx.replaceCostLinesForMonth(
            { provider: "aws", billingAccountId: CLOUDHEALTH_ACCOUNT, month: w.month },
            w.lines,
          );
          written.add(w.month);
          lines += w.lines.length;
        } catch (e) {
          ctx.logger.warn(
            {
              serviceId: "cloudhealth",
              month: w.month,
              err: e instanceof Error ? e.message : String(e),
            },
            "CloudHealth cost sync: the lines were refused; retrying next run",
          );
          failed.push(
            `CloudHealth's ${w.month} lines could not be stored; that month was not updated`,
          );
        }
      }
      // A write failure is shown before a window gap (it is the one the owner can act on).
      const gaps = [...failed, ...plan.gaps];
      // A month whose write failed is not recorded as full.
      const fullMonths = plan.fullMonths.filter(
        (m) => written.has(m) || (prev.fullMonths ?? []).includes(m),
      );
      const next: CostSyncCursor = {
        gaps: gaps.length === 0 ? {} : { [CLOUDHEALTH_ACCOUNT]: gaps[0] as string },
        synced: { [CLOUDHEALTH_ACCOUNT]: today },
        pending: {},
        ...(fullMonths.length === 0 ? {} : { fullMonths }),
      };
      return syncPassCursorSuccess(t0, fetched.bytes, encodeCostSyncCursor(PREFIX, next), lines);
    },
  };
}
