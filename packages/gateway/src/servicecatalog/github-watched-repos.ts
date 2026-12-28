// Phase 12 S6/S7: the repositories the owner watches on GitHub, read from the index and the config. Moved out of
// `sync/repo-file-capabilities.ts` (confined by the static rule `repo-file-confined`) so the deps-update reader
// (invariant I66) can refuse an upstream read of ANY watched repo, uncapped; the GitHub sync applies its cap of 50
// on top of the same list (`GITHUB_WATCHED_REPOS_CAP`). Reads only.

import type { Database } from "bun:sqlite";
import { loadNimbusGithubFromConfigDir } from "../config/nimbus-toml.ts";
import { listGithubReposFromIndex } from "../connectors/github-index-repos.ts";
import { compareCodeUnits } from "../security/findings/normalize.ts";
import { isValidRepoId } from "./repo-file-fetch.ts";

/** Every repo URN a declared service binds, from the `service` items' `metadata.repos`. */
export function boundRepoUrns(db: Database): Set<string> {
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

/**
 * Every `owner/repo` id the owner watches on GitHub: declared services' repos, Backstage Components' repos and
 * `[github] watch_repos`, valid GitHub ids only, de-duplicated case-insensitively (the first spelling kept), sorted
 * by the lower-cased id. NOT capped. Without a config dir the toml source contributes nothing.
 */
export function listAllWatchedGithubRepos(db: Database, configDir: string | undefined): string[] {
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
  return [...byKey.entries()].toSorted(([a], [b]) => compareCodeUnits(a, b)).map(([, id]) => id);
}

/**
 * Every `owner/repo` the owner has on GitHub as far as Nimbus knows (I66, U3a): {@link listAllWatchedGithubRepos}
 * plus each `metadata.repo` of an indexed GitHub item, lower-cased. The deps-update upstream read refuses all of
 * them, so a bot PR's `source_repo_url` can never point the search at one of the owner's own repositories.
 */
export function listOwnGithubRepos(db: Database, configDir: string | undefined): Set<string> {
  const out = new Set(listAllWatchedGithubRepos(db, configDir).map((id) => id.toLowerCase()));
  for (const repo of listGithubReposFromIndex(db)) out.add(repo.toLowerCase());
  return out;
}
