// Phase 8 S1b: the repo-file capabilities of a bound SyncContext (static rule `repo-file-confined`).
// Kept out of `sync-capabilities.ts`, which spreads them in. Only the GitHub and GitLab syncs may use
// them, each only for repositories of its own provider. The bound repositories are read from the
// declared-service items (`servicecatalog/declared-projection.ts` stores each service's repo URNs),
// so no config is read for those. `githubWatchedRepos` also reads `[github] watch_repos`.

import type { Database } from "bun:sqlite";
import { loadNimbusGithubFromConfigDir } from "../config/nimbus-toml.ts";
import { compareCodeUnits } from "../security/findings/normalize.ts";
import { isValidRepoId, REPO_FILE_REFRESH_MS } from "../servicecatalog/repo-file-fetch.ts";
import {
  lastFetchedAt,
  pruneRepoFilesExcept,
  type RepoFileRow,
  recordRepoFiles,
} from "../servicecatalog/repo-file-store.ts";

const REPO_FILE_SERVICES: ReadonlySet<string> = new Set(["github", "gitlab"]);

/** At most this many repos are watched for dependency-bot PRs; the rest are counted, not read. */
export const GITHUB_WATCHED_REPOS_CAP = 50;

export interface RepoFileSyncCapabilities {
  /** Provider ids of this provider's bound repos that are due (never fetched first, then oldest). */
  repoFileDue(nowMs: number): readonly string[];
  /** Replaces one of this provider's repos' fetched files. */
  recordOwnRepoFiles(repoUrn: string, rows: readonly Omit<RepoFileRow, "repoUrn">[]): void;
  /** Drops the rows of every repo no declared service binds any more. Returns repos removed. */
  pruneUnboundRepoFiles(): number;
  /**
   * Phase 12 S6: the `owner/repo` ids the GitHub sync watches for dependency-bot PRs: declared services'
   * repos, Backstage Components' repos and `[github] watch_repos`, de-duplicated case-insensitively, valid
   * GitHub ids only, sorted, capped at 50 (`dropped` counts the rest). GitHub sync only (not GitLab). The ids
   * apply to the one host the Vault names. Without a config dir the toml source contributes nothing.
   */
  githubWatchedRepos(): { readonly repos: readonly string[]; readonly dropped: number };
}

/** Every repo URN a declared service binds, from the `service` items' `metadata.repos`. */
function boundRepoUrns(db: Database): Set<string> {
  const rows = db
    .query("SELECT metadata FROM item WHERE service = 'nimbus' AND type = 'service'")
    .all() as { metadata: string | null }[];
  const out = new Set<string>();
  for (const r of rows) {
    if (r.metadata === null) continue;
    try {
      const repos = (JSON.parse(r.metadata) as Record<string, unknown>)["repos"];
      if (Array.isArray(repos)) for (const u of repos) if (typeof u === "string") out.add(u);
    } catch {
      // An unreadable row binds nothing.
    }
  }
  return out;
}

/** The repo URNs of the catalog's `Component` entities (`metadata.repos`, written as `github:owner/repo`). */
function catalogComponentRepoUrns(db: Database): string[] {
  const rows = db
    .query("SELECT metadata FROM item WHERE service = 'backstage' AND type = 'catalog_entity'")
    .all() as { metadata: string | null }[];
  const out: string[] = [];
  for (const r of rows) {
    if (r.metadata === null) continue;
    try {
      const m = JSON.parse(r.metadata) as Record<string, unknown>;
      if (m["kind"] !== "Component" || !Array.isArray(m["repos"])) continue;
      for (const u of m["repos"]) if (typeof u === "string") out.push(u);
    } catch {
      // An unreadable row names no repo.
    }
  }
  return out;
}

function watchedGithubRepos(
  db: Database,
  configDir: string | undefined,
): { repos: string[]; dropped: number } {
  const ids: string[] = [];
  for (const urn of [...boundRepoUrns(db), ...catalogComponentRepoUrns(db)]) {
    if (urn.startsWith("github:")) ids.push(urn.slice("github:".length));
  }
  if (configDir !== undefined) ids.push(...loadNimbusGithubFromConfigDir(configDir).watchRepos);
  const byKey = new Map<string, string>();
  for (const id of ids) {
    if (!isValidRepoId("github", id)) continue;
    const key = id.toLowerCase();
    if (!byKey.has(key)) byKey.set(key, id);
  }
  const sorted = [...byKey.entries()].toSorted(([a], [b]) => compareCodeUnits(a, b));
  return {
    repos: sorted.slice(0, GITHUB_WATCHED_REPOS_CAP).map(([, id]) => id),
    dropped: Math.max(0, sorted.length - GITHUB_WATCHED_REPOS_CAP),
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
      if (serviceId !== "github") {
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
