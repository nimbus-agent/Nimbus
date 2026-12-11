// Phase 8 S1b: the repo-file capabilities of a bound SyncContext (static rule `repo-file-confined`).
// Kept out of `sync-capabilities.ts`, which spreads them in. Only the GitHub and GitLab syncs may use
// them, each only for repositories of its own provider. The bound repositories are read from the
// declared-service items (`servicecatalog/declared-projection.ts` stores each service's repo URNs),
// so no config is read here.

import type { Database } from "bun:sqlite";
import { REPO_FILE_REFRESH_MS } from "../servicecatalog/repo-file-fetch.ts";
import {
  lastFetchedAt,
  pruneRepoFilesExcept,
  type RepoFileRow,
  recordRepoFiles,
} from "../servicecatalog/repo-file-store.ts";

const REPO_FILE_SERVICES: ReadonlySet<string> = new Set(["github", "gitlab"]);

export interface RepoFileSyncCapabilities {
  /** Provider ids of this provider's bound repos that are due (never fetched first, then oldest). */
  repoFileDue(nowMs: number): readonly string[];
  /** Replaces one of this provider's repos' fetched files. */
  recordOwnRepoFiles(repoUrn: string, rows: readonly Omit<RepoFileRow, "repoUrn">[]): void;
  /** Drops the rows of every repo no declared service binds any more. Returns repos removed. */
  pruneUnboundRepoFiles(): number;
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

export function buildRepoFileSyncCapabilities(
  db: Database,
  serviceId: string,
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
  };
}

export function refusingRepoFileSyncCapabilities(
  refuse: (what: string) => never,
): RepoFileSyncCapabilities {
  return {
    repoFileDue: () => refuse("repoFileDue"),
    recordOwnRepoFiles: () => refuse("recordOwnRepoFiles"),
    pruneUnboundRepoFiles: () => refuse("pruneUnboundRepoFiles"),
  };
}
