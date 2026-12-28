// One tick of the Bitbucket sync, phase by phase: finish the repository whose pull requests were
// cut off, refill the repository queue, then scan queued repositories. Each phase moves the tick's
// cursor state, and says when the tick has to stop there.

import type { SyncContext } from "../../sync/types.ts";
import { upsertFromPullRequest } from "../_lib/bitbucket/pr-upsert.ts";
import { asRecord, stringField } from "../unknown-record.ts";
import { API_ROOT, fetchBitbucketJson } from "./api.ts";
import type { BitbucketCursorV1 } from "./cursor.ts";

const MAX_REPOS_PER_SYNC = 3;
const MAX_PR_PAGES_PER_REPO = 6;
const MAX_REPO_LIST_PAGES_PER_SYNC = 1;

/** What one tick has done so far. */
export type BitbucketTick = {
  readonly ctx: SyncContext;
  readonly auth: string;
  state: BitbucketCursorV1;
  /** The workspaces seen so far: the connector keeps no list of its own, so repo names feed it. */
  readonly workspaces: Set<string>;
  upserted: number;
  bytesTransferred: number;
  maxUpdated: string;
};

export function noteWorkspace(tick: BitbucketTick, repoFull: string): void {
  const [ws = "", slug = ""] = repoFull.split("/");
  if (ws !== "" && slug !== "") tick.workspaces.add(ws);
}

export function maxIso(a: string, b: string): string {
  return a > b ? a : b;
}

function fetchJson(tick: BitbucketTick, url: string): Promise<unknown> {
  return fetchBitbucketJson(tick.ctx, tick.auth, url, (bytes) => {
    tick.bytesTransferred += bytes;
  });
}

function parseRepositoryFullNames(body: unknown): string[] {
  const rec = asRecord(body);
  if (rec === undefined) {
    return [];
  }
  const values = rec["values"];
  if (!Array.isArray(values)) {
    return [];
  }
  const out: string[] = [];
  for (const v of values) {
    const r = asRecord(v);
    const fn = r === undefined ? undefined : stringField(r, "full_name");
    if (fn?.includes("/")) {
      out.push(fn);
    }
  }
  return out;
}

function stringFieldFromBody(body: unknown, key: string): string | undefined {
  const r = asRecord(body);
  return r === undefined ? undefined : stringField(r, key);
}

/** Writes one page of pull requests and returns the next page's URL, or `null` on the last one. */
function ingestPullRequestPage(
  tick: BitbucketTick,
  repoFull: string,
  json: unknown,
): string | null {
  const now = Date.now();
  const rec = asRecord(json);
  const values = rec !== undefined && Array.isArray(rec["values"]) ? rec["values"] : [];
  for (const v of values) {
    const pr = asRecord(v);
    if (pr === undefined) {
      continue;
    }
    const uo = stringField(pr, "updated_on");
    if (uo !== undefined) {
      tick.maxUpdated = maxIso(tick.maxUpdated, uo);
    }
    if (upsertFromPullRequest(tick.ctx, repoFull, pr, now)) {
      tick.upserted += 1;
    }
  }
  const next = stringFieldFromBody(json, "next");
  return next !== undefined && next !== "" ? next : null;
}

/** Reads up to the per-repository page cap; returns the URL still to read, or `null` when done. */
async function readPullRequestPages(
  tick: BitbucketTick,
  repoFull: string,
  firstUrl: string,
): Promise<string | null> {
  let prUrl: string | null = firstUrl;
  let prPages = 0;
  while (prUrl !== null && prPages < MAX_PR_PAGES_PER_REPO) {
    const json = await fetchJson(tick, prUrl); // NOSONAR S9382: paginated - each request needs the previous page's `next` URL
    prPages += 1;
    prUrl = ingestPullRequestPage(tick, repoFull, json);
  }
  return prUrl;
}

/** Continues the repository a previous tick cut off. `true` when it is still not finished. */
export async function resumeActiveRepoPagination(tick: BitbucketTick): Promise<boolean> {
  const { activeRepo, prNext } = tick.state;
  if (activeRepo === null || prNext === null) {
    return false;
  }
  const rest = await readPullRequestPages(tick, activeRepo, prNext);
  tick.state = {
    ...tick.state,
    prNext: rest,
    activeRepo: rest === null ? null : activeRepo,
  };
  return rest !== null;
}

export async function refillPendingRepos(tick: BitbucketTick): Promise<void> {
  let repoListPagesFetched = 0;
  while (
    tick.state.pendingRepos.length === 0 &&
    repoListPagesFetched < MAX_REPO_LIST_PAGES_PER_SYNC
  ) {
    if (tick.state.reposNext === null && tick.state.repositoryPagesExhausted) {
      break;
    }
    const listUrl =
      tick.state.reposNext ??
      `${API_ROOT}/repositories?${new URLSearchParams({ role: "member", pagelen: "30" })}`;
    const json = await fetchJson(tick, listUrl);
    repoListPagesFetched += 1;
    const names = parseRepositoryFullNames(json);
    for (const n of names) noteWorkspace(tick, n);
    const nextLink = stringFieldFromBody(json, "next") ?? null;
    tick.state = {
      ...tick.state,
      pendingRepos: [...tick.state.pendingRepos, ...names],
      reposNext: nextLink,
      repositoryPagesExhausted: nextLink === null,
    };
    if (nextLink === null) {
      break;
    }
  }
}

function firstPullRequestUrl(workspace: string, repoSlug: string, since: string): string {
  const qs = new URLSearchParams();
  qs.set("pagelen", "50");
  qs.set("sort", "-updated_on");
  qs.set("q", `updated_on>${since}`);
  return `${API_ROOT}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repoSlug)}/pullrequests?${qs.toString()}`;
}

/** Scans queued repositories. `true` when one was cut off at the page cap. */
export async function scanPendingRepos(tick: BitbucketTick): Promise<boolean> {
  let reposScanned = 0;
  while (reposScanned < MAX_REPOS_PER_SYNC && tick.state.pendingRepos.length > 0) {
    const repoFull = tick.state.pendingRepos.shift();
    if (repoFull === undefined) {
      break;
    }
    reposScanned += 1;
    noteWorkspace(tick, repoFull);
    const segments = repoFull.split("/");
    const workspace = segments[0] ?? "";
    const repoSlug = segments.slice(1).join("/");
    if (workspace === "" || repoSlug === "") {
      continue;
    }
    const firstUrl = firstPullRequestUrl(workspace, repoSlug, tick.state.since);
    const rest = await readPullRequestPages(tick, repoFull, firstUrl);
    if (rest !== null) {
      tick.state = {
        since: tick.state.since,
        pendingRepos: tick.state.pendingRepos,
        reposNext: tick.state.reposNext,
        activeRepo: repoFull,
        prNext: rest,
        repositoryPagesExhausted: tick.state.repositoryPagesExhausted,
      };
      return true;
    }
  }
  return false;
}
