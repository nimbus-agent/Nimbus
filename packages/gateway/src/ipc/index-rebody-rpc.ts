import type { Database } from "bun:sqlite";
import type { Logger } from "pino";
import type { SyncScheduler } from "../sync/scheduler.ts";
import { clearSchedulerCursor } from "../sync/scheduler-store.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import { LongRunningJobRegistry } from "./_lib/long-running.ts";
import { cannotImproveAmong } from "./index-rebody-rpc/eligibility.ts";
import {
  IndexRebodyRpcError,
  parseRebodyParams,
  type RebodyParams,
} from "./index-rebody-rpc/params.ts";
import {
  computePendingByService,
  computePendingByType,
  computePendingMetaByService,
  resolveTargetServices,
} from "./index-rebody-rpc/pending.ts";

export {
  cannotImproveAmong,
  REBODY_IMPROVABLE_TYPES,
  REBODY_META_TARGETS,
  type RebodyMetaTarget,
} from "./index-rebody-rpc/eligibility.ts";
export {
  IndexRebodyRpcError,
  parseRebodyParams,
  type RebodyParams,
} from "./index-rebody-rpc/params.ts";
export {
  buildTargetServicesSql,
  computePendingByService,
  computePendingByType,
  computePendingMetaByService,
  resolveTargetServices,
} from "./index-rebody-rpc/pending.ts";

/**
 * `rebody` re-fetches item bodies for rows the V48 migration (or a connector
 * that has not yet declared completeness) left with `body_complete = 0` —
 * legacy text that is genuinely GONE from the local index and can only be
 * recovered from the source API.
 *
 * As of the V49 depth enforcement (2026-08-04), `body_complete = 0` has a
 * SECOND, orthogonal cause this command does not distinguish: a connector
 * configured below `full` depth (`metadata_only`/`summary`) is coerced at
 * `upsertIndexedItemForSync` to never claim completeness, by design, for as
 * long as that setting holds — even for a service in
 * `REBODY_IMPROVABLE_TYPES` below. `computePendingByService` counts both
 * causes together, so a `--dry-run` for such a service reports a nonzero
 * pending count that a real run cannot shrink: `forceSync` still pays for a
 * real re-sync over the network, and the depth chokepoint still discards the
 * body it fetches. Distinguishing the two — filtering `pending` to rows a
 * `full`-depth connector could actually complete — is a known gap, not
 * addressed here; it would require joining `sync_state.depth` into
 * `computePendingByService`; today the caller has to already know their own
 * connector depth settings to avoid spending quota on a service that cannot
 * benefit.
 *
 * It works by clearing a per-connector sync watermark (`scheduler_state.cursor`)
 * and letting the existing sync run from scratch. Cost is NOT uniform across
 * connectors, and callers should know which kind they have:
 *
 *   - Delta-capable / bounded-window (Slack; Gmail via history ids; Outlook
 *     via Microsoft Graph `@odata.deltaLink` — a cold-start cursor falls
 *     through to the initial `$select`-ed list request in
 *     `connectors/outlook-sync.ts`; Jira via a cold-start `updated >= -Nd`
 *     JQL floor — see `jiraJqlFromCursor` in `connectors/jira-sync.ts`, where
 *     `decodeCursor(null)` gives no floor; Confluence via the same
 *     shape — a cold-start CQL floor, `type = page AND lastModified >=
 *     now("-30d")`, built in `createConfluenceSyncable` in
 *     `connectors/confluence-sync.ts` from its own `initialSyncDepthDays =
 *     30`): even from a fully cleared watermark, the re-sync walks a bounded
 *     recent window, not the whole account. A Confluence `rebody` therefore
 *     recovers roughly the last 30 days of page edits, not the whole wiki —
 *     a page untouched longer than that stays `body_complete = 0` until it
 *     is next edited at the source.
 *   - Full-scan (Notion only): clearing the watermark re-walks EVERY page in
 *     the account. Notion resets `watermarkMs` to `-1` on a null cursor
 *     (`connectors/notion-sync.ts`) and its search request sends only an
 *     `object` filter and a sort — no server-side time floor at all (its
 *     declared `initialSyncDepthDays: 30` is never read) — so the walk never
 *     early-exits. On a large workspace that is tens of thousands of requests
 *     to recover bodies for a subset of items.
 *
 * Cost is a separate axis from completeness — do not assume "bounded window"
 * implies "will complete". `REBODY_IMPROVABLE_TYPES` below tracks
 * completeness: as of 2026-08-04, Gmail and Outlook are both bounded-window
 * (cheap, same request cost as before — `format=full` and the Graph
 * `$select=...,body` addition are free relative to the existing
 * `format=metadata`/`$select` request) AND complete: each now declares a full
 * `body:` for every message. Confluence is bounded-window (cheap, ~30 days)
 * and complete within that window: it recovers a page's whole body in the
 * search response it already pays for. Notion is full-scan (expensive) and
 * complete over successive budgeted passes, converging once no pass is cut
 * short. Notion was the "expensive AND cannot complete" worst case until
 * 2026-08-03; Confluence's fix that same day, and Gmail/Outlook's on
 * 2026-08-04, were completeness-only — none of the three was ever full-scan.
 *
 * There is deliberately no `--only-truncated` mode today, and it is not an
 * oversight — it is not implementable given how syncs work. A sync fetches by
 * page and time window; it cannot be asked for "the 340 items I have marked
 * incomplete" because no connector exposes a targeted single-item fetch. So
 * the flag would suppress writes for already-complete items (free) while
 * every API request still happened — a rate-limit "optimisation" that saves
 * zero requests. If a per-item fetch is ever added to the connector contract
 * — the same capability the browser client's resolve-miss path needs, see
 * docs/roadmap.md "Client surfaces" — then `rebody` SHOULD be reworked to
 * target `body_complete = 0` ids directly and skip the full-account scan
 * entirely. That is the condition that would make the flag meaningful; until
 * then it is theatre and must not be re-added.
 */

export type IndexRebodyRpcContext = {
  db: Database;
  logger: Logger;
  notify: (method: string, params: unknown) => void;
  /**
   * Triggers an immediate sync for a connector once its watermark has been
   * cleared. Optional: when no live `SyncScheduler` is wired, the watermark
   * clear is still durable on disk and the connector's next scheduled tick
   * picks it up.
   *
   * `setHistoryFloor` is picked as a REQUIRED member rather than an optional
   * one so a scheduler wired here without it is a compile error. The
   * alternative — an optional method called with `?.` — would silently drop a
   * `--since` the owner explicitly asked for and narrow the backfill back to
   * the connector's own 30-day floor, with nothing to show it happened.
   */
  syncScheduler?: Pick<SyncScheduler, "forceSync" | "setHistoryFloor" | "syncableFor">;
};

/**
 * `clearSchedulerCursor` runs before `forceSync` is attempted (deliberately —
 * see `runRebody`), so a `forceSync` rejection still leaves the watermark
 * cleared. That connector's next SCHEDULED sync then performs the same
 * full/bounded re-walk automatically, unprompted. This message makes that
 * consequence visible in the `index.rebodyDone` payload instead of leaving it
 * as a server-side-only `logger.warn`.
 */
export function clearedWatermarkWarning(service: string): string {
  return `${service}: forceSync failed, but its watermark was already cleared — the next scheduled sync will perform the same re-walk automatically, unprompted.`;
}

/** A target whose rows outlived every registration: there is no connector to re-walk it. */
export function unregisteredServiceWarning(service: string): string {
  return `${service}: no connector is registered for it, so nothing re-walked it; its rows stay as they are.`;
}

const rebodyRegistry = new LongRunningJobRegistry();

/**
 * Clear one service's cursor and force a re-walk. `null` on success, else the warning to report.
 *
 * Split out of `runRebody` for cognitive complexity (Sonar S3776 scored it at
 * 17) — the loop around it is now just success/failure tallying.
 *
 * A missing `syncScheduler` counts as SUCCESS, not failure: the watermark was
 * still cleared, which is the durable half of the operation, and the next
 * scheduled tick performs the re-walk. Reporting it as a failure would tell an
 * operator something went wrong when nothing did.
 */
async function resyncOneService(
  service: string,
  p: RebodyParams,
  ctx: IndexRebodyRpcContext,
): Promise<string | null> {
  // `forceSync` waits for a service with no scheduler state to register, by design. Targets come
  // from item rows, which can outlive every registration, so an unregistered one is refused here:
  // asking would wait forever.
  if (ctx.syncScheduler !== undefined && ctx.syncScheduler.syncableFor(service) === undefined) {
    ctx.logger.warn({ service }, "rebody: no connector is registered for service; skipped");
    return unregisteredServiceWarning(service);
  }
  // Clearing the watermark BEFORE attempting the sync is deliberate: a
  // `forceSync` rejection below (rate limit, auth) must not leave the
  // connector permanently stuck on its old cursor. The tradeoff — a failed
  // attempt still arms the next scheduled tick for the same re-walk — is
  // made visible via `clearedWatermarkWarning` rather than hidden.
  clearSchedulerCursor(ctx.db, service);
  if (ctx.syncScheduler === undefined) {
    return null;
  }
  // Armed immediately before the forced run so the connector cold-starts
  // from the requested window instead of its own 30-day floor. Connectors
  // that do not read `SyncContext.historyFloorMs` ignore it.
  if (p.sinceDays !== undefined) {
    ctx.syncScheduler.setHistoryFloor(service, Date.now() - p.sinceDays * 86_400_000);
  }
  try {
    // `full`: a run already in flight writes its own cursor back after the clear above, and a
    // plain force would resume from it — the "re-walk" would silently be incremental.
    await ctx.syncScheduler.forceSync(service, { full: true });
    return null;
  } catch (err) {
    ctx.logger.warn(
      {
        service,
        errMessage: err instanceof Error ? err.message : String(err),
      },
      "rebody: forceSync failed for service; watermark stays cleared for the next scheduled tick",
    );
    return clearedWatermarkWarning(service);
  }
}

async function runRebody(
  p: RebodyParams,
  ctx: IndexRebodyRpcContext,
  progress: (payload: Record<string, unknown>) => void,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  if (p.dryRun === true) {
    const pending = computePendingByService(ctx.db);
    const pendingByType = computePendingByType(ctx.db);
    return {
      dryRun: true,
      pending,
      pendingMeta: computePendingMetaByService(ctx.db),
      cannotImprove: cannotImproveAmong(pendingByType),
    };
  }

  const pendingBefore = computePendingByService(ctx.db);
  const pendingByTypeBefore = computePendingByType(ctx.db);
  const pendingMetaBefore = computePendingMetaByService(ctx.db);
  const targets = resolveTargetServices(p, ctx.db);
  let succeeded = 0;
  let failed = 0;
  const failedServices: string[] = [];
  const warnings: string[] = [];
  for (const service of targets) {
    if (signal.aborted) {
      break;
    }
    const warning = await resyncOneService(service, p, ctx); // NOSONAR S9382: sequential by design - each forceSync is a full connector sync (API quota, an I29 sync egress row); the loop honours cancellation between services and reports in-order progress
    if (warning === null) {
      succeeded += 1;
    } else {
      failed += 1;
      failedServices.push(service);
      warnings.push(warning);
    }
    progress({ done: succeeded + failed, total: targets.length, service });
  }

  const pendingAfter = computePendingByService(ctx.db);
  // Reported alongside, never summed into, the body counts: a caller has to be
  // able to tell WHICH kind of depth is still missing, and a `rebody` that
  // recovered every body while leaving metadata stale is a different outcome
  // from one that recovered both.
  const pendingMetaAfter = computePendingMetaByService(ctx.db);
  return {
    dryRun: false,
    targeted: targets,
    succeeded,
    failed,
    failedServices,
    warnings,
    cannotImprove: cannotImproveAmong(pendingByTypeBefore),
    pendingBefore,
    pendingAfter,
    pendingMetaBefore,
    pendingMetaAfter,
  };
}

function handleRebody(params: unknown, ctx: IndexRebodyRpcContext): { jobId: string } {
  const p = parseRebodyParams(params);
  return rebodyRegistry.start({
    jobIdPrefix: "rebody",
    progressMethod: "index.rebodyProgress",
    doneMethod: "index.rebodyDone",
    errorMethod: "index.rebodyError",
    emit: (m, payload) => ctx.notify(m, payload),
    run: (progress, signal) => runRebody(p, ctx, progress, signal),
  });
}

function handleRebodyCancel(params: unknown): { cancelled: boolean } {
  const rec =
    params !== null && typeof params === "object" ? (params as Record<string, unknown>) : {};
  const jobId = rec["jobId"];
  if (typeof jobId !== "string") {
    throw new IndexRebodyRpcError(-32602, "params.jobId is required");
  }
  return { cancelled: rebodyRegistry.cancel(jobId) };
}

export async function dispatchIndexRebodyRpc(
  method: string,
  params: unknown,
  ctx: IndexRebodyRpcContext,
): Promise<RpcMissOrHit> {
  return dispatchByMethod<IndexRebodyRpcContext>(method, params, ctx, {
    "index.rebody": handleRebody,
    "index.rebodyCancel": (p) => handleRebodyCancel(p),
  });
}
