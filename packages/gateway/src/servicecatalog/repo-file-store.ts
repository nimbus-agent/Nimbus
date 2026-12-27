// The only writer of `repo_file` (V111, static rule `repo-file-confined`; Phase 8 S1b). Sync code
// reaches it only through the `SyncContext` capabilities bound in `sync/repo-file-capabilities.ts`.

import type { Database } from "bun:sqlite";

import { dbRun, dbTransaction } from "../db/write.ts";

export type RepoFileStatus = "found" | "missing" | "over_cap" | "error";

export type RepoFileRow = {
  readonly repoUrn: string;
  readonly path: string;
  readonly status: RepoFileStatus;
  readonly content: string | null;
  readonly sizeBytes: number | null;
  readonly detail: string | null;
  readonly fetchedAt: number;
};

type Row = {
  repo_urn: string;
  path: string;
  status: RepoFileStatus;
  content: string | null;
  size_bytes: number | null;
  detail: string | null;
  fetched_at: number;
};

/** Replaces every row of `repoUrn` with `rows`, in one transaction. */
export function recordRepoFiles(
  db: Database,
  repoUrn: string,
  rows: readonly Omit<RepoFileRow, "repoUrn">[],
): void {
  for (const r of rows) {
    if (r.status !== "found" && r.content !== null) {
      throw new Error(`repo_file ${repoUrn} ${r.path}: content is stored only for a found file`);
    }
  }
  dbTransaction(db, () => {
    dbRun(db, "DELETE FROM repo_file WHERE repo_urn = ?", [repoUrn]);
    for (const r of rows) {
      dbRun(
        db,
        "INSERT INTO repo_file (repo_urn, path, status, content, size_bytes, detail, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [repoUrn, r.path, r.status, r.content, r.sizeBytes, r.detail, r.fetchedAt],
      );
    }
  });
}

export function readRepoFiles(db: Database, repoUrn: string): RepoFileRow[] {
  const rows = db
    .query(
      "SELECT repo_urn, path, status, content, size_bytes, detail, fetched_at FROM repo_file WHERE repo_urn = ? ORDER BY path",
    )
    .all(repoUrn) as Row[];
  return rows.map((r) => ({
    repoUrn: r.repo_urn,
    path: r.path,
    status: r.status,
    content: r.content,
    sizeBytes: r.size_bytes,
    detail: r.detail,
    fetchedAt: r.fetched_at,
  }));
}

/** When `repoUrn` was last fetched, or `null` when never. */
export function lastFetchedAt(db: Database, repoUrn: string): number | null {
  const row = db
    .query("SELECT MAX(fetched_at) AS t FROM repo_file WHERE repo_urn = ?")
    .get(repoUrn) as { t: number | null } | null;
  return row?.t ?? null;
}

/** Deletes the rows of every repository not in `keepRepoUrns` (no declared service binds it any more). */
export function pruneRepoFilesExcept(db: Database, keepRepoUrns: ReadonlySet<string>): number {
  const urns = db.query("SELECT DISTINCT repo_urn FROM repo_file").all() as { repo_urn: string }[];
  let removed = 0;
  for (const { repo_urn } of urns) {
    if (keepRepoUrns.has(repo_urn)) continue;
    dbRun(db, "DELETE FROM repo_file WHERE repo_urn = ?", [repo_urn]);
    removed++;
  }
  return removed;
}

/**
 * An owner erasure of a GitHub or GitLab connector (`nimbus data delete`, `connector remove`): every
 * fetched file of that provider's repositories goes with it. A no-op for any other service.
 */
export function deleteRepoFilesForProvider(db: Database, service: string): number {
  if (service !== "github" && service !== "gitlab") return 0;
  return dbRun(db, "DELETE FROM repo_file WHERE substr(repo_urn, 1, ?) = ?", [
    service.length + 1,
    `${service}:`,
  ]).changes;
}
