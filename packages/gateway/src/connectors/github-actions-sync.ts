import { failWhenEveryPartFailed } from "../sync/request-failed.ts";
import {
  type Syncable,
  type SyncContext,
  type SyncRequestFailedError,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import { type GhaRun, SERVICE_ID } from "./github-actions-sync/api.ts";
import { decideCleaning, type KeepLists, removeOthersRuns } from "./github-actions-sync/clean.ts";
import { decodeCursor, encodeCursor, type GhaCursor } from "./github-actions-sync/cursor.ts";
import {
  INITIAL_DEPTH_DAYS,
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
  /** The account it belongs to. */
  account: string;
  /** When someone else's repository is next looked at, by lower-case name. */
  ownReadAt: Map<string, number>;
  keepLists: KeepLists;
  unfinished: UnfinishedMemory;
}

function newMemory(account: string): Memory {
  return {
    account,
    ownReadAt: new Map(),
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
): Promise<RepoRuns | null> {
  const login = cursor.account?.login;
  if (login === undefined || routeOf(cursor, full, named) === "all") {
    return readAllRuns(run, cursor.repos, full);
  }
  const key = full.toLowerCase();
  const due = run.ctx.forced === true || run.now >= (memory.ownReadAt.get(key) ?? 0);
  if (run.limited || !due) return null;
  const read = await readOwnRuns(run, full, login);
  if (read.failure === null) memory.ownReadAt.set(key, run.now + OWN_READ_EVERY_MS);
  return read;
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
      const named = ctx.githubNamedRepos();
      const run: GhaRun = {
        ctx,
        base,
        headers: buildGithubEventHeaders(pat, null),
        now: Date.now(),
        bytes: 0,
        limited: false,
        otherAccount: false,
      };

      // A stored repository that is read no more is asked about only until its removal is over.
      const settled = (full: string): boolean => typeof cursor.clean[full] === "string";
      const undecided = stored.filter((full) => !settled(full));
      const repos = [...new Set([...indexed, ...undecided])];
      await refreshRoutes(run, cursor, repos, named);
      const account = `${base.webOrigin} ${cursor.account?.login ?? ""}`;
      if (memory.account !== account) memory = newMemory(account);

      let upserted = 0;
      let attempted = 0;
      const failures: SyncRequestFailedError[] = [];
      for (const full of indexed) {
        // One repository at a time: a rate-limit answer must slow the next request down.
        const read = await readRepo(run, cursor, memory, full, named);
        if (read === null) continue;
        upserted += read.upserted;
        attempted += 1;
        if (read.failure !== null) failures.push(read.failure);
      }
      // Before the two passes below, so that a run that ends here loses nothing they did.
      failWhenEveryPartFailed(attempted, failures);

      decideCleaning(run, cursor, repos, new Set(stored), named);
      const cleaned = await removeOthersRuns(run, cursor, memory.keepLists);
      const late = await refreshUnfinishedRuns(run, memory.unfinished, cleaned.active);
      if (run.otherAccount) forget(cursor);

      return {
        cursor: encodeCursor(cursor),
        itemsUpserted: upserted + late.upserted,
        itemsDeleted: cleaned.removed + late.deleted,
        hasMore: false,
        durationMs: Math.round(performance.now() - t0),
        bytesTransferred: run.bytes,
      };
    },
  };
}
