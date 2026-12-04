import type { Database } from "bun:sqlite";

import { RESOLVE_CANDIDATE_CAP } from "./resolve-by-url.ts";

/** What a branch or number lookup returns per row: metadata fields only, NEVER a body. */
export type RefCandidate = {
  readonly id: string;
  readonly service: string;
  readonly type: string;
  readonly title: string;
  readonly url: string | null;
  readonly modified_at: number;
  readonly branch?: string;
  readonly number?: number;
  readonly state?: string;
};

export type RefResolveResponse =
  | {
      readonly found: true;
      readonly match: RefCandidate;
      readonly candidates: readonly RefCandidate[];
    }
  | { readonly found: false };

type Row = {
  id: string;
  service: string;
  type: string;
  title: string;
  url: string | null;
  modified_at: number;
  branch: unknown;
  number?: unknown;
  state?: unknown;
};

// `INDEXED BY` pins the plan: without ANALYZE statistics the planner can prefer the generic
// `(service, type, modified_at)` index, which would turn a lookup into a scan of one service's rows.
// Each statement repeats the V112 index expressions and the partial predicate of
// `idx_item_ref_branch` / `idx_item_ref_number` (`resolve-ref-v112-sql.ts`) byte for byte, or SQLite
// will not use the index. Selected fields go through `json_type` so a JSON object/array (which
// `json_extract` hands back as serialized text) is never mistaken for a string. The SELECT list is
// repeated in each literal (not interpolated) so the lane census can scope every read.

// lane-census: scope=pr
export const BRANCH_SQL_PR = `SELECT id, service, type, title, url, modified_at,
              CASE json_type(metadata,'$.branch') WHEN 'text' THEN json_extract(metadata,'$.branch') END AS branch,
              CASE json_type(metadata,'$.number') WHEN 'integer' THEN json_extract(metadata,'$.number') END AS number,
              CASE json_type(metadata,'$.state') WHEN 'text' THEN json_extract(metadata,'$.state') END AS state
       FROM item INDEXED BY idx_item_ref_branch
       WHERE type = 'pr' AND json_extract(metadata,'$.repo') = ?
         AND json_extract(metadata,'$.branch') = ? AND service = ?
         AND json_valid(metadata)
       ORDER BY CASE WHEN json_type(metadata,'$.state') = 'text'
                          AND json_extract(metadata,'$.state') = 'open' THEN 0 ELSE 1 END,
                modified_at DESC, id ASC LIMIT ?`;

// lane-census: scope=pr
export const BRANCH_SQL_PR_ANY_SERVICE = `SELECT id, service, type, title, url, modified_at,
              CASE json_type(metadata,'$.branch') WHEN 'text' THEN json_extract(metadata,'$.branch') END AS branch,
              CASE json_type(metadata,'$.number') WHEN 'integer' THEN json_extract(metadata,'$.number') END AS number,
              CASE json_type(metadata,'$.state') WHEN 'text' THEN json_extract(metadata,'$.state') END AS state
       FROM item INDEXED BY idx_item_ref_branch
       WHERE type = 'pr' AND json_extract(metadata,'$.repo') = ?
         AND json_extract(metadata,'$.branch') = ?
         AND json_valid(metadata)
       ORDER BY CASE WHEN json_type(metadata,'$.state') = 'text'
                          AND json_extract(metadata,'$.state') = 'open' THEN 0 ELSE 1 END,
                modified_at DESC, id ASC LIMIT ?`;

// lane-census: scope=ci_run
export const BRANCH_SQL_CI = `SELECT id, service, type, title, url, modified_at,
              CASE json_type(metadata,'$.branch') WHEN 'text' THEN json_extract(metadata,'$.branch') END AS branch
       FROM item INDEXED BY idx_item_ref_branch
       WHERE type = 'ci_run' AND json_extract(metadata,'$.repo') = ?
         AND json_extract(metadata,'$.branch') = ? AND service = ?
         AND json_valid(metadata)
       ORDER BY modified_at DESC, id ASC LIMIT ?`;

// lane-census: scope=ci_run
export const BRANCH_SQL_CI_ANY_SERVICE = `SELECT id, service, type, title, url, modified_at,
              CASE json_type(metadata,'$.branch') WHEN 'text' THEN json_extract(metadata,'$.branch') END AS branch
       FROM item INDEXED BY idx_item_ref_branch
       WHERE type = 'ci_run' AND json_extract(metadata,'$.repo') = ?
         AND json_extract(metadata,'$.branch') = ?
         AND json_valid(metadata)
       ORDER BY modified_at DESC, id ASC LIMIT ?`;

// lane-census: scope=pr
export const NUMBER_SQL = `SELECT id, service, type, title, url, modified_at,
              CASE json_type(metadata,'$.branch') WHEN 'text' THEN json_extract(metadata,'$.branch') END AS branch,
              CASE json_type(metadata,'$.number') WHEN 'integer' THEN json_extract(metadata,'$.number') END AS number,
              CASE json_type(metadata,'$.state') WHEN 'text' THEN json_extract(metadata,'$.state') END AS state
       FROM item INDEXED BY idx_item_ref_number
       WHERE service = ? AND type = 'pr' AND json_extract(metadata,'$.repo') = ?
         AND json_extract(metadata,'$.number') = ?
         AND json_valid(metadata)
         AND CASE WHEN json_valid(metadata) THEN json_type(metadata,'$.number') END = 'integer'
       ORDER BY modified_at DESC, id ASC LIMIT 1`;

function toCandidate(r: Row): RefCandidate {
  return {
    id: r.id,
    service: r.service,
    type: r.type,
    title: r.title,
    url: r.url,
    modified_at: r.modified_at,
    ...(typeof r.branch === "string" && r.branch !== "" ? { branch: r.branch } : {}),
    ...(typeof r.number === "number" && Number.isInteger(r.number) ? { number: r.number } : {}),
    ...(typeof r.state === "string" && r.state !== "" ? { state: r.state } : {}),
  };
}

function respond(rows: Row[]): RefResolveResponse {
  const candidates = rows.map(toCandidate);
  const match = candidates[0];
  return match === undefined ? { found: false } : { found: true, match, candidates };
}

/** The branch query for each type, with and without a `service` filter. */
const BRANCH_SQL = {
  pr: { anyService: BRANCH_SQL_PR_ANY_SERVICE, oneService: BRANCH_SQL_PR },
  ci_run: { anyService: BRANCH_SQL_CI_ANY_SERVICE, oneService: BRANCH_SQL_CI },
} as const;

/**
 * Items on one repo's branch. `pr` ranks an `open` PR first (a branch usually has one live PR and
 * several closed ones), then newest, then id; `ci_run` is newest first. `service` is required by
 * the caller for `pr` (a PR's repo form is host-specific) and optional for `ci_run`.
 */
export function resolveItemsByBranch(
  db: Database,
  q: { type: "pr" | "ci_run"; repo: string; branch: string; service?: string },
): RefResolveResponse {
  const base = [q.repo, q.branch];
  const withSvc = q.service === undefined ? base : [...base, q.service];
  const sql = BRANCH_SQL[q.type][q.service === undefined ? "anyService" : "oneService"];
  return respond(db.query(sql).all(...withSvc, RESOLVE_CANDIDATE_CAP) as Row[]);
}

/** The `pr` with this service + repo + integer number; newest then id on a tie. */
export function resolveItemByNumber(
  db: Database,
  q: { service: string; repo: string; number: number },
): RefResolveResponse {
  return respond(db.query(NUMBER_SQL).all(q.service, q.repo, q.number) as Row[]);
}
