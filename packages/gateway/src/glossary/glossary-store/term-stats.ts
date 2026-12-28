/** What the index says about a term today, and whether a row may still be shown. */

import type { Database } from "bun:sqlite";
import { sourceFilterSql } from "../../sources/source-mapping.ts";
import type { GlossarySets, TermStats } from "../glossary-types.ts";
import type { Row } from "./rows.ts";

const TOP_SOURCE_LIMIT = 5;

/**
 * FTS MATCH needs the key quoted so a multi-word term is a phrase, not an AND.
 *
 * KNOWN LIMIT — the default unicode61 tokenizer treats `-` and `_` as
 * separators, so `"write-behind"` is really the PHRASE `write behind` and also
 * matches unhyphenated prose ("we write behind the scenes"). Measured, not
 * assumed: that query returns 2 rows against a 3-row corpus. Hyphenated and
 * underscored terms can therefore over-count slightly, and in the worst case a
 * non-term clears `min_doc_freq` on adjacent-word coincidences.
 *
 * Accepted rather than fixed: the alternative is re-scanning candidate bodies
 * for the exact surface form, which trades the whole point of using the FTS
 * index for a small accuracy gain on two of five families. The test suite
 * asserts the ACTUAL behaviour so nobody "fixes" it into a false ideal.
 */
function ftsQuery(termKey: string): string {
  return `"${termKey.replaceAll('"', '""')}"`;
}

/**
 * FTS5 raises on malformed query syntax, and term keys derive from arbitrary
 * indexed content. One bad key must not abort a whole extraction pass, so a
 * failed match degrades to "no evidence" — the term simply falls below the
 * frequency floor and is skipped.
 */
function safeFtsGet<T>(run: () => T, fallback: T): T {
  try {
    return run();
  } catch {
    return fallback;
  }
}

/**
 * The spec-§5.1 recompute. Statistics are ALWAYS derived from the live FTS
 * index — never accumulated — so the result is idempotent under re-runs,
 * edits and deletions.
 */
export function computeTermStats(
  db: Database,
  termKey: string,
  types: readonly string[],
): TermStats {
  const { sql: sourceFilter, params: sourceKeys } = sourceFilterSql(types, "i");
  // ONE grouped pass over the match: the aggregate and the contributing types are both derived
  // from the per-`(service, type)` rows, so the FTS MATCH runs once for the two of them.
  const groups = safeFtsGet(
    () =>
      db
        .query(
          `SELECT i.service AS service,
                  i.type AS type,
                  COUNT(*) AS doc_freq,
                  MIN(i.modified_at) AS first_seen,
                  MAX(i.modified_at) AS last_seen
           FROM item_fts f
           JOIN item i ON i.rowid = f.rowid
           WHERE item_fts MATCH ? AND ${sourceFilter}
           GROUP BY i.service, i.type
           ORDER BY (i.service || ':' || i.type) ASC`,
        )
        .all(ftsQuery(termKey), ...sourceKeys) as Array<{
        service: string;
        type: string;
        doc_freq: number;
        first_seen: number;
        last_seen: number;
      }>,
    [],
  );

  if (groups.length === 0) {
    return {
      docFreq: 0,
      serviceSpread: 0,
      firstSeenAt: 0,
      lastSeenAt: 0,
      topSources: [],
      contributingTypes: [],
    };
  }

  const sources = db
    .query(
      `SELECT i.id, i.title, i.url, i.service, i.modified_at
       FROM item_fts f
       JOIN item i ON i.rowid = f.rowid
       WHERE item_fts MATCH ? AND ${sourceFilter}
       ORDER BY i.modified_at DESC
       LIMIT ?`,
    )
    .all(ftsQuery(termKey), ...sourceKeys, TOP_SOURCE_LIMIT) as Array<{
    id: string;
    title: string;
    url: string | null;
    service: string;
    modified_at: number;
  }>;

  return {
    docFreq: groups.reduce((n, g) => n + g.doc_freq, 0),
    contributingTypes: groups.map((g) => `${g.service}:${g.type}`),
    serviceSpread: new Set(groups.map((g) => g.service)).size,
    firstSeenAt: Math.min(...groups.map((g) => g.first_seen)),
    lastSeenAt: Math.max(...groups.map((g) => g.last_seen)),
    topSources: sources.map((s) => ({
      itemId: s.id,
      title: s.title,
      url: s.url,
      service: s.service,
      modifiedAt: s.modified_at,
    })),
  };
}

/**
 * Whether the term occurs in at least one item of the EFFECTIVE set — the visibility test for a
 * mined term (spec § 7). Stored statistics are over the known set, so a term whose only
 * occurrences are in an excluded type keeps its row; this is what hides it. False for an empty
 * set, and for a key FTS cannot parse (the same degradation `computeTermStats` applies).
 */
export function hasEffectiveOccurrence(
  db: Database,
  termKey: string,
  effective: readonly string[],
): boolean {
  if (effective.length === 0) return false;
  const { sql: sourceFilter, params: sourceKeys } = sourceFilterSql(effective, "i");
  const row = safeFtsGet(
    () =>
      db
        .query(
          `SELECT EXISTS (
             SELECT 1 FROM item_fts f
             JOIN item i ON i.rowid = f.rowid
             WHERE item_fts MATCH ? AND ${sourceFilter}
             LIMIT 1
           ) AS hit`,
        )
        .get(ftsQuery(termKey), ...sourceKeys) as { hit: number } | null,
    null,
  );
  return row?.hit === 1;
}

/** How many consolidated terms near-miss suggestions draw from — mirrors `agents/glossary.ts`. */
export const NEAR_MISS_POOL = 500;

/** One page of a queue, in the queue's own (total) order. */
export type QueuePage = (limit: number, offset: number) => Row[];

/**
 * The queues' visibility filter. On the fast path (every known type effective) nothing can be
 * hidden, so it is the queue's one query, unchanged. Otherwise it pages through the queue in its
 * own order, keeping rows until `limit` are kept or a short page shows the queue is exhausted. A
 * row is skipped when it is mined (not `manual`/`agent`, which the mapping never hides) and has no
 * occurrence in the effective set; a skipped row is NOT touched, with no attempt recorded.
 *
 * Paging rather than one bounded over-fetch is deliberate. A hidden row is never attempted, so it
 * never moves in either queue's order (`score`, or `last_attempt_at`): with a fixed window, more
 * hidden rows than the window at the head would block every visible row for as long as the
 * exclusion lasts — and excluding a busy type such as `slack:message` makes that the normal case.
 * Each order ends in `term_key`, so pages never overlap or skip a tie.
 */
export function selectVisible(
  db: Database,
  limit: number,
  sets: GlossarySets,
  page: QueuePage,
  pageSize = limit * 4,
): Row[] {
  if (sets.fast) return page(limit, 0);
  if (limit <= 0) return [];
  const kept: Row[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const rows = page(pageSize, offset);
    for (const r of rows) {
      if (isRowVisible(db, r.term_key, r.definition_source, sets)) kept.push(r);
      if (kept.length >= limit) return kept;
    }
    if (rows.length < pageSize) return kept;
  }
}

/**
 * THE visibility rule over a row's key and provenance (spec § 7): manual and owner-accepted agent
 * terms are never hidden by the mapping; on the fast path nothing is hidden; otherwise a mined term
 * needs at least one occurrence in the effective set. `isTermVisible` and every read here use it.
 */
export function isRowVisible(
  db: Database,
  termKey: string,
  definitionSource: string | null,
  sets: GlossarySets,
): boolean {
  if (definitionSource === "manual" || definitionSource === "agent") return true;
  if (sets.fast) return true;
  return hasEffectiveOccurrence(db, termKey, sets.effective);
}
