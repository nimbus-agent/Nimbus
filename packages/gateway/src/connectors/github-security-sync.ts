// GitHub's own security alerts (Dependabot, code scanning, leaked secrets) of the watched repositories, for
// `nimbus security`. It signs in with the stored `github.pat`, through this service's shared-credential grant, and only
// reads. Every run takes the lists whose turn it is, at most sixty requests; the cursor remembers per repository and
// list what was read (`github-security/read-state.ts`), so the report can say what it could not look at.

import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { roundFailed } from "../sync/request-failed.ts";
import {
  RateLimitError,
  type Syncable,
  type SyncContext,
  type SyncRequestFailedError,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import { defaultSyncIntervalMsForService } from "./connector-catalog.ts";
import { readGithubCredentialPair, type ValidGithubBase } from "./github-api-base.ts";
import { alertExternalId, GITHUB_SECURITY_SERVICE_ID } from "./github-security/alert-mapping.ts";
import { alertClient } from "./github-security/alert-request.ts";
import { type ListRun, MAX_PAGES, readList } from "./github-security/read-list.ts";
import {
  type AlertMemory,
  carryRepos,
  decodeAlertMemory,
  dueLists,
  encodeAlertMemory,
  NOT_READ_YET,
  unreadRepo,
  withList,
} from "./github-security/read-state.ts";

const MAX_REQUESTS = 60;
/** A list is begun only when its longest turn still fits: five pages of what is open, and five of what changed. */
const REQUESTS_TO_BEGIN = 2 * MAX_PAGES;
/** How long a run may wait for the request limit it shares with GitHub's other syncs. */
const WAIT_BUDGET_MS = 2 * 60_000;

export type GithubSecuritySyncableOptions = {
  /** Test seams. */
  readonly now?: () => number;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly waitBudgetMs?: number;
};

/** The run waited long enough for the shared request limit. */
class WaitedLongEnough extends Error {}

type Credential = { readonly pat: string; readonly base: ValidGithubBase };

async function credentialOf(ctx: SyncContext): Promise<Credential | null> {
  const pair = await readGithubCredentialPair((k) => ctx.getSharedSecret("github", k));
  if (pair.kind !== "ok") {
    ctx.logger.warn(
      { serviceId: GITHUB_SECURITY_SERVICE_ID },
      "github_security sync: the stored github api_base is not valid or changed mid-read; making no request",
    );
    return null;
  }
  const pat = pair.pat?.trim() ?? "";
  return pat === "" ? null : { pat, base: pair.base };
}

/** Counts the run's requests and bounds how long it waits for them. */
function requestTurns(ctx: SyncContext, waitBudgetMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), waitBudgetMs);
  let left = MAX_REQUESTS;
  return {
    left: () => left,
    take: async (): Promise<void> => {
      try {
        await ctx.rateLimiter.acquire("github", 1, controller.signal);
      } catch (err) {
        throw controller.signal.aborted ? new WaitedLongEnough() : err;
      }
      left -= 1;
    },
    end: () => clearTimeout(timer),
  };
}

type Round = {
  readonly memory: AlertMemory;
  readonly upserted: number;
  readonly deleted: number;
};

/** No time left, or a rate limit after something was read: the run keeps what it has. */
function endsRunWell(err: unknown, read: number): boolean {
  return err instanceof WaitedLongEnough || (err instanceof RateLimitError && read > 0);
}

/** The lists whose turn it is, as many as the run has requests and time for. */
async function readDueLists(run: ListRun, start: AlertMemory): Promise<Round> {
  let memory = start;
  let upserted = 0;
  let deleted = 0;
  let unreadable = 0;
  let read = 0;
  const failures: SyncRequestFailedError[] = [];
  for (const target of dueLists(start, run.nowMs, run.ctx.forced)) {
    if (run.requestsLeft() < REQUESTS_TO_BEGIN) break;
    const before = memory.repos.find((r) => r.name === target.repo)?.lists[target.list];
    try {
      const turn = await readList(run, target, before ?? NOT_READ_YET);
      memory = withList(memory, target.repo, target.list, turn.memory);
      upserted += turn.upserted;
      deleted += turn.deleted;
      unreadable += turn.unreadable;
      read += 1;
      if (turn.error !== null) failures.push(turn.error);
    } catch (err) {
      if (!endsRunWell(err, read)) throw err;
      break; // The list that was interrupted keeps its old memory, and with it its turn.
    }
  }
  if (unreadable > 0) {
    run.ctx.logger.warn(
      { serviceId: GITHUB_SECURITY_SERVICE_ID, unreadable },
      "github_security sync: alerts that could not be read were left out",
    );
  }
  const [first] = failures;
  // The cursor goes with the failure: the lists that were tried must not be the first ones again.
  if (first !== undefined && failures.length === read) {
    throw roundFailed(first.message, encodeAlertMemory(memory));
  }
  return { memory, upserted, deleted };
}

/** A lost cursor (a new token clears it) must not leave behind the alerts of a repository nobody watches. */
function rememberedOrStored(ctx: SyncContext, cursor: string | null, nowMs: number): AlertMemory {
  const known = decodeAlertMemory(cursor, nowMs);
  return known ?? { repos: ctx.storedGithubAlertRepos().map(unreadRepo), dropped: 0 };
}

function forgetRepos(ctx: SyncContext, repos: readonly string[]): number {
  const alerts = repos.flatMap((repo) =>
    ctx.storedGithubAlerts(repo).map((a) => alertExternalId(repo, a.list, a.number)),
  );
  if (alerts.length === 0) return 0;
  ctx.writeBatch(() => {
    for (const id of alerts) ctx.deleteItem(GITHUB_SECURITY_SERVICE_ID, id);
  });
  return alerts.length;
}

export function createGithubSecuritySyncable(
  options: GithubSecuritySyncableOptions = {},
): Syncable {
  const { now = Date.now, fetchImpl, timeoutMs, waitBudgetMs = WAIT_BUDGET_MS } = options;
  return {
    serviceId: GITHUB_SECURITY_SERVICE_ID,
    defaultIntervalMs: defaultSyncIntervalMsForService(GITHUB_SECURITY_SERVICE_ID),
    initialSyncDepthDays: 0,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      const credential = await credentialOf(ctx);
      if (credential === null) return syncNoopResult(cursor, t0);
      const nowMs = now();
      const before = rememberedOrStored(ctx, cursor, nowMs);
      const { memory, forget } = carryRepos(before, ctx.githubWatchedRepos(), nowMs);
      const forgotten = forgetRepos(ctx, forget);
      const turns = requestTurns(ctx, waitBudgetMs);
      try {
        const client = alertClient(ctx, credential, {
          takeTurn: turns.take,
          ...(fetchImpl === undefined ? {} : { fetchImpl }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        });
        const { webOrigin } = credential.base;
        const run = { ctx, client, webOrigin, nowMs, requestsLeft: turns.left };
        const round = await readDueLists(run, memory);
        const deleted = round.deleted + forgotten;
        return syncPassCursorSuccess(
          t0,
          0,
          encodeAlertMemory(round.memory),
          round.upserted,
          deleted,
        );
      } finally {
        turns.end();
      }
    },
  };
}
