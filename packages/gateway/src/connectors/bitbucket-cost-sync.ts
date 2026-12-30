// Phase 7 (the Cost Pack, slice 9; owner rulings 2026-11-28): Bitbucket Pipelines minutes as cost lines, for the
// workspaces the owner lists in `[cost.bitbucket] workspaces` (nothing is fetched until that is set), priced by the
// owner's `rate_per_minute` and `size_rates` (unset: the lines are unpriced and every view says so).
//
// A companion of `bitbucket` (`bitbucket_billing`): it reads the Vault's Bitbucket credential (an Atlassian API
// token pair, or the deprecated app password pair) through its shared-credential grant. Per workspace (one billing
// account each) it lists the repositories, then each repository's pipelines newest first, and sums
// `build_seconds_used` per UTC day of `completed_on` and repository (`finops/bitbucket-pipeline-lines.ts`).
// Requests are in `bitbucket-cost-fetch.ts`.
//
// Per workspace: the current UTC month, plus the previous month until the 5th or on the workspace's first sync, plus
// any month an earlier run could not finish (`cost-month-sync.ts`). Lines are written only through
// `replaceCostLinesForMonth` (D24), ONCE per (workspace, month). A repository the listing no longer shows, or whose
// pipelines Bitbucket reports as not found, keeps its stored lines; a month that reads as empty although it holds
// lines is a `month_gap`, never a clear. When the configured rates differ from those recorded in the cursor, the
// stored lines are priced again first (`repriceOwnCostLines`, no API call).
import type { NimbusCostBitbucketConfig } from "../config/cost-bitbucket-toml.ts";
import {
  BITBUCKET_COST_PROVIDER,
  BITBUCKET_COST_SOURCE,
  bitbucketPipelineLines,
} from "../finops/bitbucket-pipeline-lines.ts";
import { type CostRates, costRatesFingerprint, rateKeyFor } from "../finops/cost-rate-price.ts";
import {
  COST_SYNC_CURSOR_PREFIXES,
  decodeCostSyncCursor,
  encodeCostSyncCursor,
} from "../finops/cost-source-gaps.ts";
import { dropTrailingSlashes } from "../string/strip-trailing-slashes.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import { basicAuthHeader } from "./atlassian-api-sync-helpers.ts";
import {
  BITBUCKET_COST_GAPS,
  type BitbucketConn,
  type BitbucketFetch,
  type BitbucketRepo,
  bitbucketRepoPipelines,
  bitbucketWorkspaceRepos,
} from "./bitbucket-cost-fetch.ts";
import { readBitbucketCredential } from "./bitbucket-credential.ts";
import {
  type CostMonthOutcome,
  costMonthsToFetch,
  own,
  runCostAccounts,
} from "./cost-month-sync.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";

export const BITBUCKET_BILLING_SERVICE_ID = BITBUCKET_COST_SOURCE;
export const BITBUCKET_API_ROOT = "https://api.bitbucket.org/2.0";
const DAY_MS = 86_400_000;
/**
 * Pipelines are listed newest first by creation but counted by `completed_on`, so the listing reaches this many days
 * before the earliest month: a pipeline created earlier that completes inside the month is not counted (a stated
 * bound; no creation boundary can guarantee it short of listing every pipeline).
 */
export const BITBUCKET_PIPELINE_LOOKBACK_DAYS = 7;
/** After this many repositories in a row failed, Bitbucket itself is in trouble: the rest wait for the next run. */
const MAX_FAILED_IN_A_ROW = 3;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.bitbucket_billing;
const prev0 = () => ({ gaps: {}, synced: {}, pending: {} });

export type BitbucketCostSyncableOptions = {
  /**
   * `[cost.bitbucket]`, read at every run so a config edit takes effect on the next one; null when the cost config
   * could not be read (the run then keeps its cursor whole: pending months and gaps survive the bad config).
   */
  readonly bitbucket: () => NimbusCostBitbucketConfig | null;
  /** Test seams. */
  readonly now?: () => number;
  readonly fetch?: BitbucketFetch;
  readonly apiRoot?: string;
  readonly maxPipelinePages?: number;
};

type RepoRead = {
  readonly repoUuid: string;
  readonly fullName: string;
  readonly pipelines: unknown[];
  readonly complete: boolean;
  readonly oldestDay: string | null;
  readonly gap: string | null;
  /** An incomplete read that another try cannot complete. */
  readonly permanent: boolean;
};

type WorkspaceData =
  | {
      readonly kind: "data";
      /** Every listed repository (a repository whose pipelines were unavailable is not in `read`). */
      readonly repos: readonly BitbucketRepo[];
      readonly read: readonly RepoRead[];
    }
  | Exclude<CostMonthOutcome, { kind: "ok" }>;

type RunState = {
  readonly c: BitbucketConn;
  readonly rates: CostRates;
  readonly today: string;
  /** Per workspace, the earliest month this run reads (`YYYY-MM`): pipelines are paged down to it ONCE. */
  readonly earliestMonth: (workspace: string) => string;
  readonly data: Map<string, WorkspaceData>;
};

/**
 * Every repository's pipelines. One that fails is named and the others are still read; when none could be read, or
 * the whole workspace has to wait or is refused, nothing is written.
 */
async function readRepositories(
  s: RunState,
  workspace: string,
  repos: readonly BitbucketRepo[],
  since: string,
): Promise<WorkspaceData> {
  const read: RepoRead[] = [];
  let failedInARow = 0;
  let failures = 0;
  for (const repo of repos) {
    const r =
      failedInARow < MAX_FAILED_IN_A_ROW
        ? await bitbucketRepoPipelines(s.c, workspace, repo, since)
        : ({ kind: "failed", gap: BITBUCKET_COST_GAPS.repoFailed(repo.fullName) } as const);
    const of = { repoUuid: repo.uuid, fullName: repo.fullName };
    if (r.kind === "failed") {
      failedInARow++;
      failures++;
      const nothing = { pipelines: [], complete: false, oldestDay: null, permanent: false };
      read.push({ ...of, ...nothing, gap: r.gap });
      continue;
    }
    failedInARow = 0;
    if (r.kind === "unavailable") continue;
    if (r.kind !== "pipelines") return r;
    const { pipelines, complete, oldestDay, gap, permanent } = r;
    read.push({ ...of, pipelines, complete, oldestDay, gap, permanent });
  }
  if (failures > 0 && failures === read.length) return { kind: "retry" };
  return { kind: "data", repos, read };
}

/** A workspace's repositories and pipelines for this run, paged once down to the day before its earliest month. */
async function workspaceData(s: RunState, workspace: string): Promise<WorkspaceData> {
  const cached = s.data.get(workspace);
  if (cached !== undefined) return cached;
  const earliest = s.earliestMonth(workspace);
  const since = new Date(
    Date.parse(`${earliest}-01T00:00:00Z`) - BITBUCKET_PIPELINE_LOOKBACK_DAYS * DAY_MS,
  )
    .toISOString()
    .slice(0, 10);
  const listing = await bitbucketWorkspaceRepos(s.c, workspace);
  const out =
    listing.kind === "repos" ? await readRepositories(s, workspace, listing.repos, since) : listing;
  s.data.set(workspace, out);
  return out;
}

function write(
  s: RunState,
  workspace: string,
  month: string,
  lines: Parameters<SyncContext["replaceCostLinesForMonth"]>[1],
): CostMonthOutcome {
  try {
    s.c.ctx.replaceCostLinesForMonth(
      { provider: BITBUCKET_COST_PROVIDER, billingAccountId: workspace, month },
      lines,
    );
  } catch (e) {
    s.c.ctx.logger.warn(
      {
        serviceId: BITBUCKET_BILLING_SERVICE_ID,
        workspace,
        month,
        err: e instanceof Error ? e.message : String(e),
      },
      "bitbucket_billing sync: the lines were refused; retrying next run",
    );
    return { kind: "retry" };
  }
  return { kind: "ok", lines: lines.length, bytes: 0 };
}

async function workspaceMonth(
  s: RunState,
  workspace: string,
  month: string,
): Promise<CostMonthOutcome> {
  const all = await workspaceData(s, workspace);
  if (all.kind !== "data") return all;
  // An empty listing is not a report of zero minutes: it must never clear a month that holds lines.
  const stored = s.c.ctx.readOwnCostLinesForMonth({
    provider: BITBUCKET_COST_PROVIDER,
    billingAccountId: workspace,
    month,
  });
  if (all.repos.length === 0 && stored.length > 0) {
    return { kind: "month_gap", reason: BITBUCKET_COST_GAPS.noRepos(workspace) };
  }
  // A repository whose pipelines were capped, refused or not readable is incomplete for the months its read does not
  // reach (a pipeline can complete a few days after it was created): for those it is treated like a repository the
  // listing no longer shows, and says so in one gap, while every other repository is still written.
  const monthFloor = new Date(
    Date.parse(`${month}-01T00:00:00Z`) - BITBUCKET_PIPELINE_LOOKBACK_DAYS * DAY_MS,
  )
    .toISOString()
    .slice(0, 10);
  const complete = all.read.filter(
    (r) => r.complete || (r.oldestDay !== null && r.oldestDay <= monthFloor),
  );
  const incomplete = all.read.filter((r) => !complete.includes(r));
  const note = incomplete
    .map((r) => r.gap)
    .filter((g): g is string => g !== null)
    .join("; ")
    .slice(0, 600);
  const mapped = bitbucketPipelineLines(workspace, month, complete, s.rates, s.today);
  // A repository the listing no longer shows (the token lost it, it moved away), or whose pipelines were not
  // available, keeps its stored lines: the month is replaced only for the repositories whose pipelines were read.
  const read = new Set(complete.map((r) => r.repoUuid));
  const kept = stored.filter((l) => l.subAccountId === null || !read.has(l.subAccountId));
  if (mapped.lines.length === 0 && stored.length > kept.length) {
    return { kind: "month_gap", reason: BITBUCKET_COST_GAPS.noPipelines(workspace, month) };
  }
  const dropped = Object.values(mapped.dropped).reduce((a, b) => a + b, 0);
  if (dropped > 0) {
    s.c.ctx.logger.info(
      { serviceId: BITBUCKET_BILLING_SERVICE_ID, workspace, month, ...mapped.dropped },
      "bitbucket_billing sync: pipelines not counted (unfinished, unreadable seconds, or outside the month)",
    );
  }
  const written = write(s, workspace, month, [...kept, ...mapped.lines]);
  if (written.kind !== "ok") return written;
  // The healthy repositories are written; the month stays PENDING until every one that failed has been read. A
  // refusal or a cap is permanent and does not hold it: a held month makes every later run read further back.
  const pending = incomplete.some((r) => !r.permanent);
  return { ...written, ...(pending ? { pending } : {}), ...(note === "" ? {} : { note }) };
}

/** The API root when it is https (http only to this machine), else null. */
function safeRoot(root: string): string | null {
  let base: URL;
  try {
    base = new URL(root);
  } catch {
    return null;
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  const ok = base.protocol === "https:" || (base.protocol === "http:" && loopback);
  return ok ? dropTrailingSlashes(root) : null;
}

export function createBitbucketCostSyncable(options: BitbucketCostSyncableOptions): Syncable {
  const fetchFn = options.fetch ?? fetchSameOriginOnly;
  return {
    serviceId: BITBUCKET_BILLING_SERVICE_ID,
    defaultIntervalMs: DAY_MS,
    initialSyncDepthDays: 62,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      const cfg = options.bitbucket();
      if (cfg === null) {
        return syncPassCursorSuccess(t0, 0, cursor ?? encodeCostSyncCursor(PREFIX, prev0()), 0);
      }
      const workspaces = cfg.workspaces;
      const prev = decodeCostSyncCursor(PREFIX, cursor);
      const keep = <T>(m: Readonly<Record<string, T>>): Record<string, T> => {
        const out: Record<string, T> = {};
        for (const w of workspaces) {
          const v = own(m, w);
          if (v !== undefined) out[w] = v;
        }
        return out;
      };
      const rates: CostRates = {
        ratePerMinute: cfg.ratePerMinute,
        currency: cfg.currency,
        keyedRates: cfg.sizeRates.map((e): readonly [string, number] => [
          rateKeyFor("size", e[0]),
          e[1],
        ]),
      };
      const recorded = prev.rates === undefined ? {} : { rates: prev.rates };
      const idle = (gaps: Record<string, string> = {}): SyncResult =>
        syncPassCursorSuccess(
          t0,
          0,
          encodeCostSyncCursor(PREFIX, {
            gaps,
            synced: keep(prev.synced),
            pending: keep(prev.pending),
            ...recorded,
          }),
          0,
        );
      if (workspaces.length === 0) return idle();
      const cred = await readBitbucketCredential((k) => ctx.getSharedSecret("bitbucket", k));
      // No credential: nothing is read, and the gaps recorded earlier are kept, not cleared.
      if (cred.kind === "none") return idle(keep(prev.gaps));
      // The credential is sent only over https (http only to this machine), whatever root a test points at.
      const apiRoot = safeRoot(options.apiRoot ?? BITBUCKET_API_ROOT);
      if (apiRoot === null) {
        return idle(
          Object.fromEntries(workspaces.map((w) => [w, BITBUCKET_COST_GAPS.insecureBase])),
        );
      }
      const fingerprint = costRatesFingerprint(rates);
      // No recorded fingerprint (a first run, or a cursor that did not decode) re-prices too: it is local and cheap,
      // and lines priced at an unknown rate must not stay as they are.
      if (prev.rates !== fingerprint) {
        try {
          const r = ctx.repriceOwnCostLines(rates);
          ctx.logger.info(
            { serviceId: BITBUCKET_BILLING_SERVICE_ID, ...r },
            "bitbucket_billing sync: re-priced the stored lines",
          );
        } catch (e) {
          ctx.logger.warn(
            {
              serviceId: BITBUCKET_BILLING_SERVICE_ID,
              err: e instanceof Error ? e.message : String(e),
            },
            "bitbucket_billing sync: re-pricing failed; retrying next run",
          );
          return idle(keep(prev.gaps));
        }
      }
      const nowMs = (options.now ?? Date.now)();
      const state: RunState = {
        c: {
          ctx,
          fetchFn,
          apiRoot,
          auth: basicAuthHeader(cred.user, cred.secret),
          ...(options.maxPipelinePages === undefined
            ? {}
            : { maxPipelinePages: options.maxPipelinePages }),
        },
        rates,
        today: new Date(nowMs).toISOString().slice(0, 10),
        earliestMonth: (workspace) => {
          const months = costMonthsToFetch(
            nowMs,
            own(prev.synced, workspace) === undefined,
            own(prev.pending, workspace) ?? [],
          );
          return [...months].sort(codeUnitCompare)[0] ?? new Date(nowMs).toISOString().slice(0, 7);
        },
        data: new Map(),
      };
      const run = await runCostAccounts(prev, workspaces, nowMs, (workspace, month) =>
        workspaceMonth(state, workspace, month),
      );
      return syncPassCursorSuccess(
        t0,
        run.bytes,
        encodeCostSyncCursor(PREFIX, { ...run.cursor, rates: fingerprint }),
        run.lines,
      );
    },
  };
}
