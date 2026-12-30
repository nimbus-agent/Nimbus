/**
 * The Azure DevOps sync (reads only): the tickets, pull requests and builds of the projects the token can see. Every
 * 15 minutes it follows each project's change stream and reads the open and the newly closed pull requests and the
 * running and newly finished builds; once a day, and on a sync by hand, it also reads the project list and asks which
 * tickets are assigned to the owner.
 */

import type { AzureDevopsConfig } from "../config/azure-devops-toml.ts";
import type { StrictConfig } from "../config/strict-section.ts";
import { mayNotRead, roundFailed } from "../sync/request-failed.ts";
import { stoppableSync } from "../sync/stoppable-run.ts";
import {
  RateLimitError,
  type Syncable,
  type SyncContext,
  SyncRequestFailedError,
  type SyncResult,
  syncNoopResult,
  UnauthenticatedError,
} from "../sync/types.ts";
import { MAX_RUNNING, readBuilds } from "./azure-devops/builds.ts";
import { FIRST_SYNC_DAYS, readChanges } from "./azure-devops/changes.ts";
import {
  type AdoCursor,
  type AdoPart,
  ALL_PARTS,
  decodeCursor,
  encodeCursor,
  freshCursor,
} from "./azure-devops/cursor.ts";
import { fetchOne } from "./azure-devops/fetch-one.ts";
import { askMine, MINE_PER_PROJECT, replaceMyWork } from "./azure-devops/mine.ts";
import { refreshProjects } from "./azure-devops/projects.ts";
import { MAX_OPEN, readPullRequests } from "./azure-devops/pull-requests.ts";
import { type AdoFetch, AdoNotAllowed } from "./azure-devops/request.ts";
import { AdoRun, type TypesMemory } from "./azure-devops/run.ts";
import { accountOf, readSignIn } from "./azure-devops/signed-in.ts";
import { defaultSyncIntervalMsForService } from "./connector-catalog.ts";

export { type AzureDevopsReport, azureDevopsReport } from "./azure-devops/cursor.ts";
export {
  azureDevopsConfiguredOrg,
  azureDevopsFetchOneUrlIsSupported,
} from "./azure-devops/fetch-one.ts";
export { parseOrg } from "./azure-devops/org.ts";
export { type AdoFetch, AdoNotAllowed, isHttpFailure } from "./azure-devops/request.ts";
export {
  lookUpTokenOwner,
  type Refused,
  SIGN_IN_WHAT,
  type TokenOwner,
} from "./azure-devops/sign-in.ts";

const SERVICE_ID = "azure_devops";

export type AzureDevopsSyncDeps = {
  /** Read at every run, so an edit takes effect on the next one. */
  readonly config: () => StrictConfig<AzureDevopsConfig>;
  /** Test seams. */
  readonly fetch?: AdoFetch;
  readonly now?: () => number;
};

function askedFloor({ historyFloorMs: asked }: SyncContext): number | null {
  return asked !== undefined && Number.isFinite(asked) ? asked : null;
}

function newCursor(ctx: SyncContext, account: string, now: number): AdoCursor {
  const asked = askedFloor(ctx);
  return freshCursor(account, asked ?? now - FIRST_SYNC_DAYS * 86_400_000, asked);
}

/** The error the scheduler acts on, with the place reached; anything unknown is passed on as it is. */
function stopped(err: unknown, state: AdoCursor): unknown {
  const resumeCursor = encodeCursor(state);
  if (err instanceof RateLimitError) {
    return new RateLimitError(err.retryAfter, err.message, { resumeCursor });
  }
  if (err instanceof UnauthenticatedError) {
    return new UnauthenticatedError(err.message, { resumeCursor });
  }
  if (err instanceof AdoNotAllowed) {
    return roundFailed(mayNotRead("Azure DevOps projects", "projects").message, resumeCursor);
  }
  return err instanceof SyncRequestFailedError ? roundFailed(err.message, resumeCursor) : err;
}

async function readTickets(run: AdoRun): Promise<boolean> {
  const finished = await readChanges(run);
  if (finished) await askMine(run);
  return finished;
}

const READERS: Readonly<Record<AdoPart, (run: AdoRun) => Promise<boolean>>> = {
  tickets: readTickets,
  pull_requests: readPullRequests,
  builds: readBuilds,
};

/** Read to its end only because the token's rights do not cover it. */
const wasRefused = ({ prs, builds }: AdoCursor, part: AdoPart): boolean =>
  (part === "pull_requests" && prs.refused) || (part === "builds" && builds.refused);

/**
 * Whether all parts were read to their end; if not, the next run goes on with what is left. A part that fails is
 * tried again at the usual time, and only a run that read nothing at all has failed.
 */
async function readRound(run: AdoRun, projects: readonly string[] | null): Promise<boolean> {
  const { state, ctx } = run;
  await refreshProjects(run, projects);
  const goesOn = ctx.forced !== true && state.unfinished.length > 0;
  const parts = goesOn ? state.unfinished : ALL_PARTS;
  // Until a part was read, it is still to do: a pause or a dead token leaves the rest for the next run.
  state.unfinished = parts;
  const failures = new Map<AdoPart, SyncRequestFailedError>();
  for (const part of parts) {
    try {
      if (!(await READERS[part](run))) continue;
    } catch (err) {
      if (!(err instanceof SyncRequestFailedError)) throw err;
      failures.set(part, err);
    }
    state.unfinished = state.unfinished.filter((left) => left !== part);
  }
  const [first] = failures.values();
  const nothingRead = parts.every((part) => failures.has(part) || wasRefused(state, part));
  if (first !== undefined && nothingRead) throw first;
  return state.unfinished.length === 0;
}

/** What the owner has more of than is read. */
function truncatedBy(state: AdoCursor): { truncated?: string } {
  const more = [
    ...(state.mineCapped
      ? [`more than ${String(MINE_PER_PROJECT)} tickets are assigned to you in one project`]
      : []),
    ...(state.prs.openCapped
      ? [`only ${MAX_OPEN.toLocaleString("en-US")} open pull requests are read`]
      : []),
    ...(state.builds.runningCapped
      ? [`only ${String(MAX_RUNNING)} running builds of a project are read`]
      : []),
  ];
  return more.length === 0 ? {} : { truncated: more.join("; ") };
}

export function createAzureDevopsSyncable(deps: AzureDevopsSyncDeps): Syncable {
  const { config, fetch, now = Date.now } = deps;
  const memory: TypesMemory = new Map();

  const sync = async (
    ctx: SyncContext,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<SyncResult> => {
    const t0 = performance.now();
    const signedIn = await readSignIn(ctx);
    if (signedIn === null) return syncNoopResult(cursor, t0);

    const account = accountOf(signedIn);
    const stored = decodeCursor(cursor);
    const state = stored?.account === account ? stored : newCursor(ctx, account, now());
    const setting = config();
    state.refused = setting.kind === "error" ? setting.message : null;
    // The list is a limit: a typing error in it must neither read more than was meant nor remove anything.
    if (setting.kind === "error") {
      throw roundFailed(
        `[azure_devops] in nimbus.toml is refused: ${setting.message}`,
        encodeCursor(state),
      );
    }
    if (ctx.forced === true) memory.clear();
    const run = new AdoRun({ ctx, creds: signedIn, state, now, memory, fetch, signal });
    const ended = (place: string | null, hasMore: boolean): SyncResult => ({
      cursor: place,
      itemsUpserted: run.upserted,
      itemsDeleted: run.deleted,
      hasMore,
      durationMs: Math.round(performance.now() - t0),
      ...truncatedBy(state),
    });
    let finished = false;
    let failure: unknown;
    try {
      finished = await readRound(run, setting.config.projects);
    } catch (err) {
      failure = err;
    }
    signal.throwIfAborted();
    const why = failure === undefined ? undefined : stopped(failure, state);
    // Not an answer of Azure DevOps: a new sign-in does not explain it.
    if (why !== undefined && why === failure) throw failure;
    const current = await readSignIn(ctx);
    // Somebody signed in with another account meanwhile: what this run knows of the old one must not come back.
    if (current === null || accountOf(current) !== account) return ended(null, true);
    if (failure instanceof UnauthenticatedError && current.token !== signedIn.token) {
      return ended(encodeCursor(state), true);
    }
    if (why !== undefined) throw why;
    replaceMyWork(run, signedIn.userId);
    return ended(encodeCursor(state), !finished);
  };

  const { sync: run, abortForRemoval } = stoppableSync(sync);
  // Counted, not a flag: the same object may be registered again after a new sign-in.
  let removals = 0;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: defaultSyncIntervalMsForService(SERVICE_ID),
    initialSyncDepthDays: FIRST_SYNC_DAYS,
    sync: run,
    fetchOne: (ctx, url) => {
      const at = removals;
      return fetchOne(ctx, url, { config, memory, now, fetch, removed: () => removals !== at });
    },
    abortForRemoval: async () => {
      removals += 1;
      await abortForRemoval();
    },
  };
}
