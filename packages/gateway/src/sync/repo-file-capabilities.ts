// Phase 8 S1b: the repo-file capabilities of a bound SyncContext (static rule `repo-file-confined`).
// Kept out of `sync-capabilities.ts`, which spreads them in. Only the GitHub and GitLab syncs may use
// them, each only for repositories of its own provider. The bound repositories are read from the
// declared-service items (`servicecatalog/declared-projection.ts` stores each service's repo URNs),
// so no config is read for those. `githubWatchedRepos` also reads `[github] watch_repos`, through the
// uncapped `listAllWatchedGithubRepos` (`servicecatalog/github-watched-repos.ts`), and caps it here.

import type { Database } from "bun:sqlite";
import {
  boundRepoUrns,
  listAllWatchedGithubRepos,
} from "../servicecatalog/github-watched-repos.ts";
import { REPO_FILE_REFRESH_MS } from "../servicecatalog/repo-file-fetch.ts";
import {
  lastFetchedAt,
  pruneRepoFilesExcept,
  type RepoFileRow,
  recordRepoFiles,
} from "../servicecatalog/repo-file-store.ts";

const REPO_FILE_SERVICES: ReadonlySet<string> = new Set(["github", "gitlab"]);

/** At most this many repos are watched for dependency-bot PRs and for security alerts; the rest are counted, not read. */
export const GITHUB_WATCHED_REPOS_CAP = 50;

export interface RepoFileSyncCapabilities {
  /** Provider ids of this provider's bound repos that are due (never fetched first, then oldest). */
  repoFileDue(nowMs: number): readonly string[];
  /** Replaces one of this provider's repos' fetched files. */
  recordOwnRepoFiles(repoUrn: string, rows: readonly Omit<RepoFileRow, "repoUrn">[]): void;
  /** Drops the rows of every repo no declared service binds any more. Returns repos removed. */
  pruneUnboundRepoFiles(): number;
  /**
   * The `owner/repo` ids watched for dependency-bot PRs and for security alerts: declared services'
   * repos, Backstage Components' repos and `[github] watch_repos`, de-duplicated case-insensitively, valid
   * GitHub ids only, sorted, capped at 50 (`dropped` counts the rest). The GitHub sync and GitHub's security alerts only (not GitLab). The ids
   * apply to the one host the Vault names. Without a config dir the toml source contributes nothing.
   */
  githubWatchedRepos(): { readonly repos: readonly string[]; readonly dropped: number };
}

/** The sync's capped view of {@link listAllWatchedGithubRepos}: the first 50, the rest counted as `dropped`. */
function watchedGithubRepos(
  db: Database,
  configDir: string | undefined,
): { repos: string[]; dropped: number } {
  const all = listAllWatchedGithubRepos(db, configDir);
  return {
    repos: all.slice(0, GITHUB_WATCHED_REPOS_CAP),
    dropped: Math.max(0, all.length - GITHUB_WATCHED_REPOS_CAP),
  };
}

export function buildRepoFileSyncCapabilities(
  db: Database,
  serviceId: string,
  opts: { readonly configDir?: string } = {},
): RepoFileSyncCapabilities {
  const allowed = (what: string): void => {
    if (!REPO_FILE_SERVICES.has(serviceId)) {
      throw new Error(`${what} is not available to "${serviceId}".`);
    }
  };
  const prefix = `${serviceId}:`;
  return {
    repoFileDue: (nowMs) => {
      allowed("repoFileDue");
      const due: { id: string; at: number }[] = [];
      for (const urn of boundRepoUrns(db)) {
        if (!urn.startsWith(prefix)) continue;
        const at = lastFetchedAt(db, urn);
        if (at !== null && nowMs - at < REPO_FILE_REFRESH_MS) continue;
        due.push({ id: urn.slice(prefix.length), at: at ?? Number.NEGATIVE_INFINITY });
      }
      return due.toSorted((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1)).map((d) => d.id);
    },
    recordOwnRepoFiles: (repoUrn, rows) => {
      allowed("recordOwnRepoFiles");
      if (!repoUrn.startsWith(prefix)) {
        throw new Error(`${serviceId} may record only ${prefix} repositories, not ${repoUrn}`);
      }
      recordRepoFiles(db, repoUrn, rows);
    },
    pruneUnboundRepoFiles: () => {
      allowed("pruneUnboundRepoFiles");
      return pruneRepoFilesExcept(db, boundRepoUrns(db));
    },
    // Its own check, not `allowed`: GitLab may use the repo-file capabilities but not this one.
    githubWatchedRepos: () => {
      if (serviceId !== "github" && serviceId !== "github_security") {
        throw new Error(`githubWatchedRepos is not available to "${serviceId}".`);
      }
      return watchedGithubRepos(db, opts.configDir);
    },
  };
}

export function refusingRepoFileSyncCapabilities(
  refuse: (what: string) => never,
): RepoFileSyncCapabilities {
  return {
    repoFileDue: () => refuse("repoFileDue"),
    recordOwnRepoFiles: () => refuse("recordOwnRepoFiles"),
    pruneUnboundRepoFiles: () => refuse("pruneUnboundRepoFiles"),
    githubWatchedRepos: () => refuse("githubWatchedRepos"),
  };
}
