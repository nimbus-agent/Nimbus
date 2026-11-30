// Phase 8 S1b: fetches the allowlisted repository files (CODEOWNERS, catalog-info.yaml) of the
// repositories declared services bind, during the GitHub and GitLab syncs — modelled on the PR
// changed-file pass (`prfiles/pr-file-fetch.ts`). Bounded: at most REPO_FILE_REPOS_PER_TICK repos a
// tick, one awaited rate-limit token per request, and a repo is recorded only when every path of it
// was fetched, so a pass cut short leaves the previous record (or none) rather than a partial one.

import type { RepoFileRow } from "./repo-file-store.ts";

export type RepoProvider = "github" | "gitlab";

/** The only paths ever requested, in each forge's documented CODEOWNERS search order. */
export const REPO_FILE_PATHS: Readonly<Record<RepoProvider, readonly string[]>> = {
  github: [
    ".github/CODEOWNERS",
    "CODEOWNERS",
    "docs/CODEOWNERS",
    "catalog-info.yaml",
    "catalog-info.yml",
  ],
  gitlab: [
    "CODEOWNERS",
    "docs/CODEOWNERS",
    ".gitlab/CODEOWNERS",
    "catalog-info.yaml",
    "catalog-info.yml",
  ],
};

export const REPO_FILE_MAX_BYTES = 65_536;
export const REPO_FILE_REPOS_PER_TICK = 3;
export const REPO_FILE_REFRESH_MS = 6 * 3_600_000;

export type FetchedFile =
  | { readonly kind: "found"; readonly content: string; readonly sizeBytes: number }
  | { readonly kind: "missing" }
  | { readonly kind: "over_cap"; readonly sizeBytes: number }
  | { readonly kind: "error"; readonly detail: string };

/** Throws only `RateLimitError`, or (GitHub only) `UnauthenticatedError`; everything else is a result. */
export type RepoFileFetcher = (providerId: string, path: string) => Promise<FetchedFile>;

export type RepoFilePassDeps = {
  readonly provider: RepoProvider;
  /** Provider ids of the due repos, oldest fetch first (`ctx.repoFileDue`). */
  readonly due: readonly string[];
  readonly fetch: RepoFileFetcher;
  readonly record: (repoUrn: string, rows: readonly Omit<RepoFileRow, "repoUrn">[]) => void;
  readonly tryAcquire: () => Promise<boolean>;
  readonly nowMs: number;
};

function toRow(path: string, f: FetchedFile, nowMs: number): Omit<RepoFileRow, "repoUrn"> {
  switch (f.kind) {
    case "found":
      return {
        path,
        status: "found",
        content: f.content,
        sizeBytes: f.sizeBytes,
        detail: null,
        fetchedAt: nowMs,
      };
    case "missing":
      return {
        path,
        status: "missing",
        content: null,
        sizeBytes: null,
        detail: null,
        fetchedAt: nowMs,
      };
    case "over_cap":
      return {
        path,
        status: "over_cap",
        content: null,
        sizeBytes: f.sizeBytes,
        detail: null,
        fetchedAt: nowMs,
      };
    default:
      return {
        path,
        status: "error",
        content: null,
        sizeBytes: null,
        detail: f.detail,
        fetchedAt: nowMs,
      };
  }
}

/** Every allowlisted path of one repo, or `undefined` when the token budget ran out midway. */
async function fetchRepo(
  deps: RepoFilePassDeps,
  providerId: string,
): Promise<Omit<RepoFileRow, "repoUrn">[] | undefined> {
  const rows: Omit<RepoFileRow, "repoUrn">[] = [];
  for (const path of REPO_FILE_PATHS[deps.provider]) {
    if (!(await deps.tryAcquire())) return undefined;
    rows.push(toRow(path, await deps.fetch(providerId, path), deps.nowMs));
  }
  return rows;
}

export async function runRepoFilePass(
  deps: RepoFilePassDeps,
): Promise<{ fetchedRepos: number; skippedForBudget: number }> {
  const batch = deps.due.slice(0, REPO_FILE_REPOS_PER_TICK);
  let fetchedRepos = 0;
  for (let i = 0; i < batch.length; i++) {
    const providerId = batch[i] as string;
    // A RateLimitError / UnauthenticatedError from the fetcher propagates: the pass stops there.
    const rows = await fetchRepo(deps, providerId);
    if (rows === undefined) return { fetchedRepos, skippedForBudget: batch.length - i };
    deps.record(`${deps.provider}:${providerId}`, rows);
    fetchedRepos++;
  }
  return { fetchedRepos, skippedForBudget: 0 };
}
