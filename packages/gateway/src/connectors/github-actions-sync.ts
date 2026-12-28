import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { failWhenEveryPartFailed } from "../sync/request-failed.ts";
import {
  type Syncable,
  type SyncContext,
  type SyncRequestFailedError,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import { constantTimeStringEqual } from "../util/timing-safe-compare.ts";
import { type GhaRun, SERVICE_ID } from "./github-actions-sync/api.ts";
import { decideCleaning, type KeepLists, removeOthersRuns } from "./github-actions-sync/clean.ts";
import { decodeCursor, encodeCursor, type GhaCursor } from "./github-actions-sync/cursor.ts";
import {
  INITIAL_DEPTH_DAYS,
  type OwnVisits,
  type RepoRuns,
  readAllRuns,
  readOwnRuns,
} from "./github-actions-sync/read-runs.ts";
import { forget, type Named, refreshRoutes, routeOf } from "./github-actions-sync/routes.ts";
import {
  newUnfinishedMemory,
  refreshUnfinishedRuns,
  type UnfinishedMemory,
} from "./github-actions-sync/unfinished.ts";
import { readGithubCredentialPair, type ValidGithubBase } from "./github-api-base.ts";
import { buildGithubEventHeaders } from "./github-rest-support.ts";

export { githubActionsRunMetadata } from "./github-actions-sync/run-row.ts";

/** How often the owner's pull requests in someone else's repository are looked at. */
const OWN_READ_EVERY_MS = 600_000;

export type GithubActionsSyncableOptions = {
  ensureGithubMcpRunning: () => Promise<void>;
};

/** What the syncable remembers between runs; all of it may be lost at any time. */
interface Memory {
  /** Tells a changed token from that of the last run that ended well, without keeping it. */
  token: string;
  /** The token GitHub last named the account of, told apart the same way. */
  confirmedToken: string;
  /** The account it belongs to. */
  account: string;
  /** When someone else's repository is next looked at, by lower-case name. */
  ownReadAt: Map<string, number>;
  /** Where the reading of its pull requests has come to, by the same name. */
  ownVisits: Map<string, OwnVisits>;
  keepLists: KeepLists;
  unfinished: UnfinishedMemory;
}

function newMemory(account: string): Memory {
  return {
    token: "",
    confirmedToken: "",
    account,
    ownReadAt: new Map(),
    ownVisits: new Map(),
    keepLists: new Map(),
    unfinished: newUnfinishedMemory(),
  };
}

type Credential = { readonly pat: string; readonly base: ValidGithubBase };

/** `null` when there is nothing to sign in with, or nothing that can be trusted. */
async function readCredential(ctx: SyncContext): Promise<Credential | null> {
  // The base is a shared secret, read exactly like the PAT, as ONE consistent pair. Absent =
  // github.com; present but invalid, or changed mid-read, FAILS CLOSED (no request, never the
  // public API).
  const pair = await readGithubCredentialPair((k) => ctx.getSharedSecret("github", k));
  if (pair.kind !== "ok") {
    ctx.logger.warn(
      { serviceId: SERVICE_ID },
      "github_actions sync: the stored github api_base is not valid or changed mid-read; making no request",
    );
    return null;
  }
  const pat = pair.pat?.trim() ?? "";
  return pat === "" ? null : { pat, base: pair.base };
}

/** One repository by its route, or `null` when it is not its turn. */
async function readRepo(
  run: GhaRun,
  cursor: GhaCursor,
  memory: Memory,
  full: string,
  named: Named,
): Promise<(RepoRuns & { readonly visited?: string }) | null> {
  const login = cursor.account?.login;
  if (login === undefined || routeOf(cursor, full, named) === "all") {
    return readAllRuns(run, cursor.repos, full);
  }
  const key = full.toLowerCase();
  const due = run.ctx.forced === true || run.now >= (memory.ownReadAt.get(key) ?? 0);
  if (run.limited || !due) return null;
  const visits = memory.ownVisits.get(key) ?? { readAt: new Map(), openAfter: null };
  memory.ownVisits.set(key, visits);
  return { ...(await readOwnRuns(run, full, login, visits)), visited: key };
}

const NOTHING_LATER = { upserted: 0, deleted: 0 };

/** The one-time removal, then the runs that had not ended. */
async function laterPasses(
  run: GhaRun,
  cursor: GhaCursor,
  memory: Memory,
  known: { readonly repos: readonly string[]; readonly stored: readonly string[]; named: Named },
): Promise<{ upserted: number; deleted: number }> {
  decideCleaning(run, cursor, known.repos, new Set(known.stored), known.named);
  const cleaned = await removeOthersRuns(run, cursor, memory.keepLists, known.named);
  if (run.otherAccount) return { upserted: 0, deleted: cleaned.removed };
  const late = await refreshUnfinishedRuns(run, memory.unfinished, cleaned.active);
  return { upserted: late.upserted, deleted: cleaned.removed + late.deleted };
}

/** What the reading of the indexed repositories came to. */
interface Reading {
  upserted: number;
  attempted: number;
  readonly failures: SyncRequestFailedError[];
  /** The repositories of other people that had their turn, by lower-case name. */
  readonly visited: string[];
}

/** One repository at a time: a rate-limit answer must slow the next request down. */
async function readRepos(
  run: GhaRun,
  cursor: GhaCursor,
  memory: Memory,
  repos: readonly string[],
  named: Named,
): Promise<Reading> {
  const reading: Reading = { upserted: 0, attempted: 0, failures: [], visited: [] };
  for (const full of repos) {
    if (run.otherAccount) break;
    const read = await readRepo(run, cursor, memory, full, named);
    if (read === null) continue;
    reading.upserted += read.upserted;
    reading.attempted += 1;
    if (read.failure !== null) reading.failures.push(read.failure);
    if (read.visited !== undefined) reading.visited.push(read.visited);
  }
  return reading;
}

/** Every repository just read waits for its next read, a failed one too: none is asked for every minute. */
function holdOwnReads(run: GhaRun, memory: Memory, visited: readonly string[]): void {
  if (run.limited) return;
  for (const key of visited) memory.ownReadAt.set(key, run.now + OWN_READ_EVERY_MS);
}

function isRepoName(full: string): boolean {
  const slash = full.indexOf("/");
  return slash > 0 && slash < full.length - 1;
}

export function createGithubActionsSyncable(options: GithubActionsSyncableOptions): Syncable {
  let memory = newMemory("");
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 60 * 1000,
    initialSyncDepthDays: INITIAL_DEPTH_DAYS,
    async sync(ctx: SyncContext, rawCursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureGithubMcpRunning();
      const credential = await readCredential(ctx);
      if (credential === null) return syncNoopResult(rawCursor, t0);
      const { pat, base } = credential;

      // Only repositories known from THIS instance (their `url` is on its web origin).
      const indexed = ctx
        .listIndexedMetadataValuesForOrigin("github", "repo", base.webOrigin)
        .filter(isRepoName);
      const stored = ctx.ciRunRepos(base.webOrigin).filter(isRepoName);
      if (indexed.length === 0 && stored.length === 0) return syncNoopResult(rawCursor, t0);

      const cursor = decodeCursor(rawCursor);
      // A token this process has no name for can be another person's: ask before anything rests on it.
      const token = bytesToHex(blake3(new TextEncoder().encode(pat)));
      if (!constantTimeStringEqual(memory.confirmedToken, token) && cursor.account !== undefined) {
        cursor.account = { ...cursor.account, nextAt: 0 };
      }
      const named = ctx.githubNamedRepos();
      const run: GhaRun = {
        ctx,
        base,
        headers: buildGithubEventHeaders(pat, null),
        now: Date.now(),
        bytes: 0,
        limited: false,
        otherAccount: false,
        accountConfirmed: false,
      };

      // A stored repository that is read no more is asked about only until its removal is over.
      const settled = (full: string): boolean => typeof cursor.clean[full] === "string";
      const undecided = stored.filter((full) => !settled(full));
      const repos = [...new Set([...indexed, ...undecided])];
      await refreshRoutes(run, cursor, repos, named);
      const account = `${base.webOrigin} ${cursor.account?.login ?? ""}`;
      if (!constantTimeStringEqual(memory.token, token) || memory.account !== account) {
        memory = newMemory(account);
      }

      const { upserted, attempted, failures, visited } = await readRepos(
        run,
        cursor,
        memory,
        indexed,
        named,
      );
      // Before the two passes below, so that a run that ends here loses nothing they did.
      // With another account nothing failed, and the cursor that starts over must be kept.
      if (!run.otherAccount) failWhenEveryPartFailed(attempted, failures);
      holdOwnReads(run, memory, visited);

      const later = run.otherAccount
        ? NOTHING_LATER
        : await laterPasses(run, cursor, memory, { repos, stored, named });
      if (run.otherAccount) forget(cursor);
      // Only now: the cursor of a run that failed is not kept, and the next one must ask again.
      memory.token = token;
      if (run.accountConfirmed) memory.confirmedToken = token;

      return {
        cursor: encodeCursor(cursor),
        itemsUpserted: upserted + later.upserted,
        itemsDeleted: later.deleted,
        hasMore: false,
        durationMs: Math.round(performance.now() - t0),
        bytesTransferred: run.bytes,
      };
    },
  };
}
