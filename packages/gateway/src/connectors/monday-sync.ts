/**
 * The monday.com sync (reads only). It spends at most a share of the account's daily API calls and
 * names its own next run (`SyncResult.nextSyncAt`). After each run it rebuilds "my open work" from
 * the index.
 */

import { DEFAULT_MONDAY_CONFIG, type NimbusMondayToml } from "../config/monday-toml.ts";
import { WORK_SNAPSHOT_MAX_IDS } from "../index/work-snapshot-store.ts";
import type { CallBudgetState } from "../sync/call-budget-capabilities.ts";
import { httpFailed, unexpectedAnswer } from "../sync/request-failed.ts";
import {
  RateLimitError,
  type Syncable,
  type SyncContext,
  type SyncResult,
  syncNoopResult,
  UnauthenticatedError,
} from "../sync/types.ts";
import {
  MondayDailyLimit,
  MondayFailure,
  type MondayFetch,
  mondayQuery,
} from "./monday-sync/api.ts";
import { listBoards } from "./monday-sync/boards.ts";
import { dayPlan, nextSyncTime, utcDay } from "./monday-sync/budget.ts";
import { chooseColumns } from "./monday-sync/columns.ts";
import {
  decodeCursor,
  encodeCursor,
  freshCursor,
  type MondayCursor,
  type MondayReport,
} from "./monday-sync/cursor.ts";
import { fetchMondayItem, reserveMondayCall } from "./monday-sync/fetch-one.ts";
import { askAssignedToMe } from "./monday-sync/mine.ts";
import { addHiddenBoard, type PassRun, runPass } from "./monday-sync/pass.ts";
import { ME_QUERY } from "./monday-sync/queries.ts";
import { CallsSpent, MondayRemoved, MondaySession } from "./monday-sync/session.ts";
import { asRecord, stringField } from "./unknown-record.ts";

export type { MondayFetch } from "./monday-sync/api.ts";
export { utcDay } from "./monday-sync/budget.ts";
export {
  mondayConfiguredBaseUrl,
  mondayFetchOneUrlIsSupported,
} from "./monday-sync/fetch-one.ts";

const SERVICE_ID = "monday";
const FIRST_SYNC_DAYS = 30;
const BOARDS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type MondaySyncableOptions = {
  ensureMondayMcpRunning: () => Promise<void>;
  /** `[monday]`, read per sync so an edit applies without a restart. */
  config?: () => NimbusMondayToml;
  /** Test seams. */
  fetch?: MondayFetch;
  now?: () => number;
};

export type MondayAccount = { readonly userId: string; readonly baseUrl: string };

/**
 * Who a token belongs to. `null` when monday's answer does not name a numeric user id and an
 * account address made of letters, digits and hyphens.
 */
export async function lookUpMondayAccount(
  token: string,
  fetchImpl?: MondayFetch,
): Promise<MondayAccount | null> {
  const { data } = await mondayQuery(token, ME_QUERY, {}, { fetch: fetchImpl });
  const me = asRecord(data["me"]);
  const id = me?.["id"];
  const userId = typeof id === "number" || typeof id === "string" ? String(id) : "";
  const slug = stringField(asRecord(me?.["account"]) ?? {}, "slug") ?? "";
  if (!/^\d+$/.test(userId) || !/^[a-z0-9-]+$/.test(slug)) return null;
  return { userId, baseUrl: `https://${slug}.monday.com` };
}

function reportFor(state: MondayCursor, config: NimbusMondayToml): MondayReport {
  const boardsWithoutColumns = state.boards.flatMap((board) => {
    const { missing } = chooseColumns(board.columns, config.boards.get(board.id));
    return missing.length === 0 ? [] : [{ id: board.id, name: board.name, missing }];
  });
  return {
    ...(config.dailyCalls === undefined ? {} : { dailyCalls: config.dailyCalls }),
    boardsWithoutColumns,
  };
}

/** The config lines that would name the columns a board is missing. */
function columnFix(board: MondayReport["boardsWithoutColumns"][number]): string {
  const keys = board.missing.map((role) => `${role} = "<column id>" or "none"`).join(", ");
  return `[monday.boards."${board.id}"] ${keys}`;
}

/** For `connector.status`: today's calls, and the boards on which a column was not found. */
export function mondayStatusDetail(
  cursor: string | null,
  budget: CallBudgetState,
): Record<string, unknown> {
  const report = decodeCursor(cursor)?.report;
  const plan = dayPlan(budget, report?.dailyCalls);
  return {
    callsToday: plan.used,
    dailyCallBudget: plan.allowance,
    accountDailyLimit: budget.total,
    boardsWithoutColumns: (report?.boardsWithoutColumns ?? []).map((b) => ({
      ...b,
      fix: columnFix(b),
    })),
  };
}

async function refreshBoards(run: PassRun): Promise<void> {
  const { state, session } = run;
  const now = session.now();
  // An empty list is read again, so a run never ends without asking monday anything.
  const fresh = state.boards.length > 0 && now - state.boardsAt < BOARDS_MAX_AGE_MS;
  if (fresh && state.listing === null) return;
  state.boards = await listBoards(session, state);
  state.boardsAt = now;
  state.size = freshCursor(state.account).size;
  const listed = new Set(state.boards.map((b) => b.id));
  const kept = new Set([...listed, ...state.hidden]);
  state.marks = Object.fromEntries(Object.entries(state.marks).filter(([id]) => kept.has(id)));
  if (state.pass !== null) state.pass.queue = state.pass.queue.filter((id) => kept.has(id));
  for (const id of state.boards.flatMap((b) => b.subitemBoards ?? [])) addHiddenBoard(state, id);
}

function startPass(run: PassRun, historyFloorMs: number | undefined): void {
  const { state, session } = run;
  if (state.pass !== null) return;
  const cold = Object.keys(state.marks).length === 0;
  const floor =
    cold && historyFloorMs !== undefined && Number.isFinite(historyFloorMs)
      ? historyFloorMs
      : session.now() - FIRST_SYNC_DAYS * 86_400_000;
  state.pass = {
    floor,
    queue: [...new Set([...state.boards.map((b) => b.id), ...state.hidden])],
    partial: {},
    backfill: {},
  };
}

async function runMondayPass(run: PassRun, userId: string): Promise<void> {
  try {
    await run.session.open();
    await refreshBoards(run);
    // Before the pass when the last one finished, else after this one does.
    await askAssignedToMe(run, userId);
    startPass(run, run.ctx.historyFloorMs);
    if (run.state.pass !== null) await runPass(run, run.state.pass);
  } catch (err) {
    if (!(err instanceof CallsSpent)) throw err;
  }
  if (run.state.pass?.queue.length === 0) run.state.pass = null;
  await askAssignedToMe(run, userId);
}

/** "My open work", from the index. A failed write keeps the old list; the sync has succeeded. */
function replaceMyWork(run: PassRun, account: MondayAccount): void {
  try {
    run.ctx.replaceWorkSnapshot(
      "assigned",
      run.ctx.assignedOpenItems({
        assigneeId: account.userId,
        urlPrefix: `${account.baseUrl}/`,
        answer: run.state.mine.answer,
        limit: WORK_SNAPSHOT_MAX_IDS,
      }),
    );
  } catch (err) {
    run.ctx.logger.warn(
      { service: SERVICE_ID, err: err instanceof Error ? err.message : String(err) },
      "work snapshot kept: it could not be rebuilt from the index",
    );
  }
}

/** A rate limit or a refused token keeps the place reached. Any other refusal is a failed request. */
function stopped(run: PassRun, err: unknown): unknown {
  run.state.report = reportFor(run.state, run.config);
  const resumeCursor = encodeCursor(run.state);
  if (err instanceof RateLimitError) {
    const day = utcDay(run.session.now());
    if (err instanceof MondayDailyLimit && !run.session.plan().totalKnown) {
      run.ctx.callBudget().markSmallAccount(day);
    }
    return new RateLimitError(err.retryAfter, err.message, { resumeCursor });
  }
  if (err instanceof UnauthenticatedError) {
    return new UnauthenticatedError(err.message, { resumeCursor });
  }
  if (err instanceof MondayFailure) {
    const what = "monday.com boards and items";
    return err.status >= 400 ? httpFailed(what, err.status) : unexpectedAnswer(what);
  }
  return err;
}

type SignedIn = MondayAccount & { readonly token: string; readonly account: string };

async function readAccount(ctx: SyncContext): Promise<SignedIn | null> {
  const [token, userId, baseUrl] = await Promise.all([
    ctx.getSecret("api_token"),
    ctx.getSecret("user_id"),
    ctx.getSecret("base_url"),
  ]);
  if (!token || !userId || !baseUrl) return null;
  return { token, userId, baseUrl, account: `${userId}@${baseUrl}` };
}

export function createMondaySyncable(options: MondaySyncableOptions): Syncable {
  const now = options.now ?? Date.now;
  // Counted, not a flag: the same object may be registered again after a new sign-in.
  let removals = 0;
  const removedSinceNow = (): (() => boolean) => {
    const at = removals;
    return () => removals !== at;
  };
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: FIRST_SYNC_DAYS,
    fetchOne: (ctx, url) =>
      fetchMondayItem(ctx, url, { ...options, now, removed: removedSinceNow() }),
    reserveFetchOneCall: (ctx) => reserveMondayCall(ctx, { ...options, now }),
    abortForRemoval: async () => {
      removals += 1;
    },
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      const removed = removedSinceNow();
      await options.ensureMondayMcpRunning();
      const signedIn = await readAccount(ctx);
      if (signedIn === null) return syncNoopResult(cursor, t0);

      const config = options.config?.() ?? DEFAULT_MONDAY_CONFIG;
      const stored = decodeCursor(cursor);
      const state: MondayCursor =
        stored?.account === signedIn.account ? stored : freshCursor(signedIn.account);
      const session = new MondaySession(
        ctx,
        signedIn.token,
        config.dailyCalls,
        options.fetch,
        now,
        removed,
      );
      const run: PassRun = { ctx, session, state, config, upserted: 0 };
      // Signed in as someone else while this run was going: nothing of it applies to them.
      const replaced = async (): Promise<boolean> =>
        (await readAccount(ctx))?.account !== signedIn.account;
      const afresh = (): SyncResult => ({
        ...syncNoopResult(null, t0),
        itemsUpserted: run.upserted,
        nextSyncAt: now(),
      });
      try {
        await runMondayPass(run, signedIn.userId);
      } catch (err) {
        if (err instanceof MondayRemoved || (await replaced())) return afresh();
        throw stopped(run, err);
      }
      if ((await replaced()) || removed()) return afresh();

      replaceMyWork(run, signedIn);
      state.report = reportFor(state, config);
      const unfinished = state.pass !== null || state.listing !== null || state.boardsAt === 0;
      return {
        cursor: encodeCursor(state),
        itemsUpserted: run.upserted,
        itemsDeleted: 0,
        hasMore: unfinished,
        nextSyncAt: nextSyncTime({
          now: now(),
          plan: session.plan(),
          callsPerRun: unfinished
            ? session.calls
            : Math.ceil((state.boards.length || 1) / state.size.boards),
          holdsPagePosition: Object.keys(state.pass?.partial ?? {}).length > 0,
        }),
        durationMs: Math.round(performance.now() - t0),
        bytesTransferred: session.bytes,
      };
    },
  };
}
