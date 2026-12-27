// The SQL side of the GitHub sync: one stored row, and which rows need their record read (again).
// Reached only through the capabilities of `sync/github-row-capabilities.ts`.

import type { Database } from "bun:sqlite";
import { itemPrimaryKey, webOriginUrlLikePattern } from "../../index/item-store.ts";
import { isGithubRepoFull } from "../_lib/github/ids.ts";
import { asRecord } from "../unknown-record.ts";

// Declared here too: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "github";

/** How long a "not shown" answer stands before the record is asked for once more. */
export const NOT_SHOWN_RETRY_MS = 24 * 60 * 60 * 1000;
const RECHECK_RECENT_MS = 60 * 60 * 1000;
const RECHECK_OLD_MS = 24 * 60 * 60 * 1000;
const RECENTLY_CHANGED_MS = 7 * 24 * 60 * 60 * 1000;

export type StoredGithubItem = {
  readonly type: string;
  readonly title: string;
  readonly body: string;
  readonly bodyComplete: boolean;
  readonly url: string | null;
  readonly canonicalUrl: string | null;
  readonly modifiedAt: number;
  readonly syncedAt: number;
  readonly authorId: string | null;
  readonly pinned: boolean;
  readonly metadata: Record<string, unknown>;
};

function parseRecord(raw: string | null): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(raw ?? "{}") as unknown) ?? {};
  } catch {
    return {};
  }
}

export function selectStoredGithubItem(db: Database, externalId: string): StoredGithubItem | null {
  const row = db
    .query<
      {
        type: string;
        title: string;
        body: string | null;
        body_complete: number;
        url: string | null;
        canonical_url: string | null;
        modified_at: number;
        synced_at: number;
        author_id: string | null;
        pinned: number;
        metadata: string | null;
      },
      [string]
    >(
      `SELECT type, title, body, body_complete, url, canonical_url, modified_at, synced_at, author_id,
              pinned, metadata FROM item WHERE id = ?`,
    )
    .get(itemPrimaryKey(SERVICE_ID, externalId));
  if (row === null) return null;
  return {
    type: row.type,
    title: row.title,
    body: row.body ?? "",
    bodyComplete: row.body_complete === 1,
    url: row.url,
    canonicalUrl: row.canonical_url,
    modifiedAt: row.modified_at,
    syncedAt: row.synced_at,
    authorId: row.author_id,
    pinned: row.pinned === 1,
    metadata: parseRecord(row.metadata),
  };
}

export interface FallbackPrCandidate {
  readonly externalId: string;
  readonly repoFull: string;
  readonly num: number;
  /** The row's `url`; null for a row an older version stored without its link. */
  readonly url: string | null;
}

export type GithubRowSelection = {
  readonly nowMs?: number;
  /** External ids left out before the limit (rows whose last request failed). */
  readonly skip?: readonly string[];
};

/**
 * True when `metadata` already carries a non-null `additions` field. Unparseable JSON has none (mirrors the
 * SQL's `ELSE 1` arm): a row that cannot be proven to have stats stays a candidate.
 */
function hasStats(metadata: Record<string, unknown>): boolean {
  // lane-census: scope=pr service=github
  return metadata["additions"] !== undefined && metadata["additions"] !== null;
}

const NUMBER_RE = /^[1-9]\d{0,9}$/;

/** `<owner>/<repo>#<n>` split; null for a name that is no repository or a number that is none. */
function prRef(externalId: string): { repoFull: string; num: number } | null {
  const hash = externalId.lastIndexOf("#");
  const repoFull = externalId.slice(0, Math.max(0, hash));
  const digits = externalId.slice(hash + 1);
  return NUMBER_RE.test(digits) && isGithubRepoFull(repoFull)
    ? { repoFull, num: Number.parseInt(digits, 10) }
    : null;
}

/**
 * The repositories (lower case) of pull requests stored WITHOUT a link that belong to the instance at
 * `webOrigin`. A repository name carries no host, so its linked rows decide: this instance must have at
 * least one linked row, no linked row of the same repository may be on another origin, and either the
 * repository has a linked row here or no `github` row at all is linked elsewhere. Anything else is left
 * alone: a wrong guess would write one instance's pull request over another's.
 */
// lane-census: scope=pr service=github
function linklessReposOf(db: Database, webOrigin: string): string[] {
  const linkless = db
    .query<{ repo: string | null }, []>(
      `SELECT DISTINCT CASE WHEN json_valid(metadata) THEN lower(json_extract(metadata, '$.repo')) END AS repo
         FROM item WHERE service = 'github' AND type = 'pr' AND (url IS NULL OR url = '')`,
    )
    .all()
    .flatMap((r) => (typeof r.repo === "string" ? [r.repo] : []));
  if (linkless.length === 0) return [];
  const linked = db
    .query<{ repo: string | null; here: number }, [string]>(
      String.raw`SELECT DISTINCT
           CASE WHEN json_valid(metadata) THEN lower(json_extract(metadata, '$.repo')) END AS repo,
           url LIKE ? ESCAPE '\' AS here
         FROM item WHERE service = 'github' AND url IS NOT NULL AND url <> ''`,
    )
    .all(webOriginUrlLikePattern(webOrigin));
  const here = new Set(linked.filter((l) => l.here === 1).map((l) => l.repo));
  const elsewhere = new Set(linked.filter((l) => l.here !== 1).map((l) => l.repo));
  if (here.size === 0) return [];
  return linkless.filter((r) => !elsewhere.has(r) && (here.has(r) || elsewhere.size === 0));
}

/**
 * Candidates for a pull-detail fetch, on this instance only. Four independent reasons:
 *   1. an event said something changed (`$.detail_due`): these go first;
 *   2. the title is still the id-only `PR #<n>` fallback (the events feed carries no title);
 *   3. size statistics are missing: `additions`/`deletions`/`changed_files`/`commits` exist only on the
 *      single-PR response, never on events or searches;
 *   4. the row has no link (an older version erased it) and `linklessReposOf` says it belongs here.
 *
 * The SQL deliberately over-selects: `title LIKE 'PR #%'` also matches a REAL title that merely starts
 * with that text ("PR #142 fix bug"), which would otherwise re-qualify forever and starve rows that need
 * the request. The JS loop keeps such a row only when its title is the EXACT fallback or another reason
 * holds. `json_extract` sits behind `json_valid`, and a row whose metadata cannot be parsed stays a
 * candidate: malformed JSON must never read as "has stats".
 *
 * Left out: a bot PR (`$.bot_pr`) that is neither due nor without a link, because the bot-PR pass owns its
 * detail fetch and a year of them must not use this budget; a record GitHub did not show in the last day,
 * or at all (`$.not_shown`, until an event mentions it); and `skip`.
 */
// lane-census: scope=pr service=github
export function selectPrEnrichCandidates(
  db: Database,
  limit: number,
  webOrigin: string,
  opts: GithubRowSelection = {},
): FallbackPrCandidate[] {
  const rows = db
    .query<
      { external_id: string; title: string; metadata: string | null; url: string | null },
      [string, string, string, number, number]
    >(
      String.raw`SELECT external_id, title, metadata, url FROM (
         SELECT *, json_valid(metadata) AS ok,
                CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END AS m,
                (url IS NULL OR url = '') AS linkless
           FROM item WHERE service = 'github' AND type = 'pr'
       )
       WHERE (url LIKE ? ESCAPE '\'
              OR (linkless AND lower(json_extract(m, '$.repo')) IN (SELECT value FROM json_each(?))))
         AND (linkless OR title LIKE 'PR #%' OR NOT ok
              OR json_extract(m, '$.additions') IS NULL
              OR json_extract(m, '$.detail_due') = 1)
         AND (json_extract(m, '$.bot_pr') IS NULL OR linkless OR json_extract(m, '$.detail_due') = 1)
         AND external_id NOT IN (SELECT value FROM json_each(?))
         AND (json_extract(m, '$.detail_due') = 1 OR json_extract(m, '$.not_shown') IS NULL)
         AND (json_extract(m, '$.not_found_at_ms') IS NULL OR json_extract(m, '$.not_found_at_ms') <= ?)
       ORDER BY json_extract(m, '$.detail_due') = 1 DESC, modified_at DESC LIMIT ?`,
    )
    .all(
      webOriginUrlLikePattern(webOrigin),
      JSON.stringify(linklessReposOf(db, webOrigin)),
      JSON.stringify(opts.skip ?? []),
      (opts.nowMs ?? Date.now()) - NOT_SHOWN_RETRY_MS,
      limit * 3, // over-select; the loop below narrows
    );
  const out: FallbackPrCandidate[] = [];
  for (const r of rows) {
    const ref = prRef(r.external_id);
    if (ref === null) continue;
    const meta = parseRecord(r.metadata);
    const onlyLikeMatched =
      r.title !== `PR #${String(ref.num)}` &&
      hasStats(meta) &&
      meta["detail_due"] !== true &&
      r.url !== null &&
      r.url !== "";
    if (onlyLikeMatched) continue;
    out.push({ externalId: r.external_id, ...ref, url: r.url });
    if (out.length >= limit) break;
  }
  return out;
}

export type OpenRecheckCandidate = {
  readonly externalId: string;
  readonly type: "pr" | "issue";
  readonly repoFull: string;
  readonly num: number;
};

/** `<owner>/<repo>#issue-<n>` split, like `prRef`. */
function issueRef(externalId: string): { repoFull: string; num: number } | null {
  return externalId.includes("#issue-") ? prRef(externalId.replace("#issue-", "#")) : null;
}

/**
 * Open pull requests and issues of this instance whose record was not read for a while, the longest unread
 * first: an hour when changed within a week, else a day (a bot PR always a day). `$.record_read_at_ms` is the
 * clock (`recordReadAtMs`), and `synced_at` for a row no version that keeps it has written yet. A row with `$.detail_due` belongs to the pass above. The limit
 * is applied after the names are checked: a row that can never be asked about must not hold a place.
 */
// lane-census: scope=pr,issue service=github
export function selectOpenRecheckCandidates(
  db: Database,
  limit: number,
  webOrigin: string,
  opts: GithubRowSelection = {},
): OpenRecheckCandidate[] {
  const now = opts.nowMs ?? Date.now();
  const rows = db
    .query<
      { external_id: string; type: "pr" | "issue" },
      [string, number, number, number, number, string]
    >(
      String.raw`SELECT external_id, type FROM item
       WHERE service = 'github' AND type IN ('pr', 'issue') AND json_valid(metadata)
         AND json_extract(metadata, '$.state') = 'open'
         AND url LIKE ? ESCAPE '\'
         AND json_extract(metadata, '$.detail_due') IS NULL
         AND COALESCE(json_extract(metadata, '$.record_read_at_ms'), synced_at) <= CASE
               WHEN modified_at >= ? AND json_extract(metadata, '$.bot_pr') IS NULL THEN ? ELSE ? END
         AND (json_extract(metadata, '$.not_found_at_ms') IS NULL OR json_extract(metadata, '$.not_found_at_ms') <= ?)
         AND external_id NOT IN (SELECT value FROM json_each(?))
       ORDER BY COALESCE(json_extract(metadata, '$.record_read_at_ms'), synced_at), id`,
    )
    .all(
      webOriginUrlLikePattern(webOrigin),
      now - RECENTLY_CHANGED_MS,
      now - RECHECK_RECENT_MS,
      now - RECHECK_OLD_MS,
      now - NOT_SHOWN_RETRY_MS,
      JSON.stringify(opts.skip ?? []),
    );
  const out: OpenRecheckCandidate[] = [];
  for (const r of rows) {
    if (out.length >= limit) break;
    const ref = r.type === "issue" ? issueRef(r.external_id) : prRef(r.external_id);
    if (ref !== null) out.push({ externalId: r.external_id, type: r.type, ...ref });
  }
  return out;
}
