/**
 * V111 - repository files (Phase 8 S1b, static rule `repo-file-confined`).
 *
 * `repo_file`: one row per (repository, allowlisted path) the GitHub and GitLab syncs fetched from the
 * default branch of a repository a declared service binds — `CODEOWNERS` and `catalog-info.yaml` in
 * their documented locations. `status` says what the fetch found: `found` (with `content`), `missing`,
 * `over_cap` (over 64 KiB; content not stored) or `error` (`detail` says why). A repository with NO row
 * was never fetched, which a brief must keep apart from "fetched, and there is no CODEOWNERS".
 * `repo_urn` is `<provider>:<providerId>`, the `ServiceConfig.repos` form. Not the `item` table: the
 * content is parsed by the gateway and never embedded or full-text searched. Written only by
 * `servicecatalog/repo-file-store.ts`.
 */
export const REPO_FILE_V111_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS repo_file (
  repo_urn TEXT NOT NULL,
  path TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('found', 'missing', 'over_cap', 'error')),
  content TEXT,
  size_bytes INTEGER,
  detail TEXT,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (repo_urn, path)
) WITHOUT ROWID`,
];
