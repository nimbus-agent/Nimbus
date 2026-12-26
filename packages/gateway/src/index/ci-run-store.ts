import type { Database } from "bun:sqlite";

import { webOriginUrlLikePattern } from "./like-pattern.ts";

/**
 * Reads over one service's stored CI runs, in the order of the UNIQUE(service, external_id) index, so
 * every call is a short range read however many runs are stored.
 */

export interface StoredCiRun {
  readonly id: string;
  readonly externalId: string;
  readonly url: string | null;
  readonly metadata: string | null;
  /** When the run was created at the source. */
  readonly modifiedAt: number;
  readonly syncedAt: number;
}

/** What separates the repository from the run number in a run's external id. */
export const RUN_MARK = "#run-";
/** Sorts after every character an external id can hold. */
const LAST = String.fromCodePoint(0x10ffff);

/** The next `limit` runs after `after`; only those of `repoFull` (exact spelling) when it is given. */
export function selectCiRunsAfter(
  db: Database,
  service: string,
  opts: { readonly repoFull?: string; readonly after: string; readonly limit: number },
): StoredCiRun[] {
  const prefix = opts.repoFull === undefined ? "" : `${opts.repoFull}${RUN_MARK}`;
  let from = prefix;
  if (opts.after > from) from = opts.after;
  return db
    .query<StoredCiRun, [string, string, string, number]>(
      `SELECT id, external_id AS externalId, url, metadata, modified_at AS modifiedAt, synced_at AS syncedAt
         FROM item
        WHERE service = ?1 AND +type = 'ci_run' AND external_id > ?2 AND external_id < ?3
        ORDER BY external_id LIMIT ?4`,
    )
    .all(service, from, `${prefix}${LAST}`, opts.limit);
}

/**
 * Every repository spelling that has stored runs, found by jumping from one to the next. A repository
 * whose first and last run are both on another instance is left out: its name must never reach this one.
 */
export function selectCiRunRepos(db: Database, service: string, webOrigin: string): string[] {
  const next = db.query<{ e: string }, [string, string]>(
    "SELECT external_id AS e FROM item WHERE service = ? AND external_id > ? ORDER BY external_id LIMIT 1",
  );
  const onOrigin = db.query<{ n: number }, [string, string, string, string]>(
    String.raw`SELECT COUNT(*) AS n FROM (
         SELECT * FROM (SELECT url FROM item WHERE service = ?1 AND external_id > ?2 AND external_id < ?3
                         ORDER BY external_id LIMIT 1)
         UNION ALL
         SELECT * FROM (SELECT url FROM item WHERE service = ?1 AND external_id > ?2 AND external_id < ?3
                         ORDER BY external_id DESC LIMIT 1))
        WHERE url LIKE ?4 ESCAPE '\'`,
  );
  const like = webOriginUrlLikePattern(webOrigin);
  const out: string[] = [];
  let after = "";
  for (let row = next.get(service, after); row !== null; row = next.get(service, after)) {
    const cut = row.e.indexOf(RUN_MARK);
    if (cut <= 0) {
      after = row.e;
      continue;
    }
    const repo = row.e.slice(0, cut);
    const prefix = `${repo}${RUN_MARK}`;
    after = `${prefix}${LAST}`;
    if ((onOrigin.get(service, prefix, after, like)?.n ?? 0) > 0) out.push(repo);
  }
  return out;
}

/** The head branches of the stored pull requests of one GitHub repository, on one instance. */
export function selectGithubPrBranches(
  db: Database,
  repoFull: string,
  webOrigin: string,
): string[] {
  // lane-census: scope=pr service=github
  const rows = db
    .query<{ b: string | null }, [string, string]>(
      String.raw`SELECT DISTINCT CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.branch') END AS b
         FROM item
        WHERE service = 'github' AND type = 'pr' AND url LIKE ?2 ESCAPE '\'
          AND lower(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.repo') END) = lower(?1)`,
    )
    .all(repoFull, webOriginUrlLikePattern(webOrigin));
  return rows.flatMap((r) => (typeof r.b === "string" && r.b !== "" ? [r.b] : []));
}
