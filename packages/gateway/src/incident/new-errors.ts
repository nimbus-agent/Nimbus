import type { Database } from "bun:sqlite";
import type { CandidateError } from "./incident-record-types.ts";
import { oneLine } from "./lanes/caps.ts";

export type NewErrorQuery = {
  /** The Sentry projects of one service. */
  readonly projects: readonly string[];
  /** Both ends belong to the window. */
  readonly fromMs: number;
  readonly untilMs: number;
  /** An earlier end that does not belong to it: the next deployment. */
  readonly beforeMs: number | null;
  /** The alert itself, which is no news. */
  readonly excludeItemId: string;
  readonly limit: number;
};

type ErrorRow = { id: string; title: string; url: string | null; first_seen: number };

/** The Sentry issues first seen in a window, the earliest first; `total` also counts what is not listed. */
export function selectNewErrors(
  db: Database,
  q: NewErrorQuery,
): { readonly total: number; readonly items: readonly CandidateError[] } {
  if (q.projects.length === 0) return { total: 0, items: [] };
  const marks = q.projects.map(() => "?").join(", ");
  // `modified_at` is when an issue was last seen, never before the first time; it keeps old issues out of the JSON.
  const rows = db
    .query(
      `SELECT id, title, url, first_seen FROM (
         SELECT id, title, url,
                CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.firstSeen') END AS first_seen,
                CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.project') END AS project
           FROM item
          WHERE service = 'sentry' AND type = 'error_issue' AND modified_at >= ? AND id <> ?)
        WHERE project IN (${marks}) AND first_seen >= ? AND first_seen <= ? AND first_seen < ?
        ORDER BY first_seen ASC, id ASC`,
    )
    .all(
      q.fromMs,
      q.excludeItemId,
      ...q.projects,
      q.fromMs,
      q.untilMs,
      q.beforeMs ?? Number.MAX_SAFE_INTEGER,
    ) as ErrorRow[];
  return {
    total: rows.length,
    items: rows.slice(0, q.limit).map((r) => ({
      id: r.id,
      title: oneLine(r.title),
      url: r.url,
      firstSeenMs: r.first_seen,
    })),
  };
}
