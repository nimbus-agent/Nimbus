/** Reading terms for a brief: lookups, visible pages and counts. */

import type { Database } from "bun:sqlite";
import type { GlossarySets, GlossaryTerm } from "../glossary-types.ts";
import { parseJsonArray, type Row, toTerm } from "./rows.ts";
import { computeTermStats, isRowVisible, type QueuePage, selectVisible } from "./term-stats.ts";

export function getTerm(db: Database, termKey: string): GlossaryTerm | null {
  const r = db.query("SELECT * FROM glossary_term WHERE term_key = ?").get(termKey) as Row | null;
  return r === null ? null : toTerm(r);
}

/**
 * The first consolidated term, in `term_key` order, that lists the query as a synonym and that a
 * reader resolving `sets` sees. A hidden holder is skipped rather than returned, so it cannot mask
 * a visible one that lists the same synonym (the visibility check runs only on a synonym hit).
 */
export function findBySynonym(
  db: Database,
  normalizedQuery: string,
  sets: GlossarySets,
): GlossaryTerm | null {
  const rows = db
    .query(
      `SELECT * FROM glossary_term WHERE status = 'consolidated' AND synonyms <> '[]'
       ORDER BY term_key ASC`,
    )
    .all() as Row[];
  const needle = normalizedQuery.toLowerCase();
  for (const r of rows) {
    const hit = parseJsonArray<string>(r.synonyms).some((s) => s.toLowerCase() === needle);
    if (hit && isRowVisible(db, r.term_key, r.definition_source, sets)) return toTerm(r);
  }
  return null;
}

/**
 * Consolidated terms, authored ones first.
 *
 * `score` keeps its single meaning — strength of MINED evidence — so an
 * authored-but-unattested term legitimately scores 0. Ranking policy lives
 * here instead, which fixes three readers at once: list mode, the agent's
 * near-miss pool, and the extraction pass's near-miss pool. Without it an
 * authored term would sort last and be the first dropped from the 500-term
 * pool — the deliberately-authored term being the least likely to be
 * suggested.
 */
export function listConsolidated(db: Database, limit: number): GlossaryTerm[] {
  return (db.query(CONSOLIDATED_PAGE_SQL).all(limit, 0) as Row[]).map(toTerm);
}

/** `listConsolidated`'s order, ending in `term_key` so pages never overlap or skip a tie. */
const CONSOLIDATED_PAGE_SQL = `SELECT * FROM glossary_term WHERE status = 'consolidated'
       ORDER BY (definition_source = 'manual') DESC, score DESC, term_key ASC
       LIMIT ? OFFSET ?`;

/** The smallest page `listVisibleConsolidated` reads, so a small `limit` does not page row by row. */
const VISIBLE_PAGE_MIN = 50;

/**
 * `listConsolidated` restricted to the terms a reader resolving `sets` sees (spec § 7). On the
 * fast path it IS `listConsolidated`. Otherwise it pages in the same order until `limit` visible
 * rows are kept or the table is exhausted, so `limit` counts visible terms and a hidden head of
 * high-scoring terms cannot crowd out the visible ones.
 *
 * With `recomputeStats`, each visible MINED row's `docFreq`, `serviceSpread` and `topSources` are
 * replaced by figures over the effective set (`effectiveView`): display only, never written. A
 * caller that uses only the keys (the near-miss pool) passes `false` and pays no extra FTS query.
 */
export function listVisibleConsolidated(
  db: Database,
  limit: number,
  sets: GlossarySets,
  opts: { recomputeStats: boolean },
): GlossaryTerm[] {
  if (sets.fast) return listConsolidated(db, limit);
  const page: QueuePage = (n, offset) => db.query(CONSOLIDATED_PAGE_SQL).all(n, offset) as Row[];
  const pageSize = Math.max(limit, VISIBLE_PAGE_MIN);
  const terms = selectVisible(db, limit, sets, page, pageSize).map(toTerm);
  return opts.recomputeStats ? terms.map((t) => effectiveView(db, t, sets)) : terms;
}

/**
 * One term as a reader resolving `sets` sees it (spec § 7). Display only: nothing is written.
 * Identity on the fast path. Otherwise:
 * - stored `nearMisses` naming a term the reader cannot see are dropped, for every row (a
 *   suggestion the reader follows to a miss is a loop with no exit);
 * - a MINED term's `docFreq`, `serviceSpread` and `topSources` are recomputed over the EFFECTIVE
 *   set, since stored statistics are over the known set. Manual and agent rows keep their stored
 *   figures: they are never hidden, and their statistics are not the point of the entry.
 */
export function effectiveView(db: Database, term: GlossaryTerm, sets: GlossarySets): GlossaryTerm {
  if (sets.fast) return term;
  const nearMisses = term.nearMisses.filter((key) => {
    const r = db
      .query("SELECT definition_source FROM glossary_term WHERE term_key = ?")
      .get(key) as { definition_source: string | null } | null;
    return r === null || isRowVisible(db, key, r.definition_source, sets);
  });
  if (term.definitionSource === "manual" || term.definitionSource === "agent") {
    return { ...term, nearMisses };
  }
  const stats = computeTermStats(db, term.termKey, sets.effective);
  return {
    ...term,
    docFreq: stats.docFreq,
    serviceSpread: stats.serviceSpread,
    topSources: stats.topSources,
    nearMisses,
  };
}

export function listAllKeys(db: Database): string[] {
  const rows = db.query("SELECT term_key FROM glossary_term").all() as Array<{ term_key: string }>;
  return rows.map((r) => r.term_key);
}

/**
 * The brief's counts. `total` counts the consolidated terms a reader resolving `sets` sees: on the
 * fast path that is every consolidated row (one aggregate, no FTS query); otherwise mined rows
 * without an effective occurrence are subtracted, at one `EXISTS ... LIMIT 1` per consolidated
 * mined term. `hidden` is that subtracted count (0 on the fast path), so the brief can say why
 * terms are missing. `pending` and `vetoed` stay whole-table: they are queue bookkeeping, and
 * filtering them would cost one FTS query per queued term on every brief, so the pending count
 * includes terms waiting on an excluded source.
 */
export function countByStatus(
  db: Database,
  sets: GlossarySets,
): {
  total: number;
  hidden: number;
  pending: number;
  vetoed: number;
  manual: number;
  agent: number;
} {
  const r = db
    .query(
      `SELECT
         SUM(CASE WHEN status = 'consolidated' THEN 1 ELSE 0 END) AS total,
         SUM(CASE WHEN status = 'pending'      THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'vetoed'       THEN 1 ELSE 0 END) AS vetoed,
         SUM(CASE WHEN definition_source = 'manual' THEN 1 ELSE 0 END) AS manual,
         SUM(CASE WHEN definition_source = 'agent'  THEN 1 ELSE 0 END) AS agent
       FROM glossary_term`,
    )
    .get() as {
    total: number | null;
    pending: number | null;
    vetoed: number | null;
    manual: number | null;
    agent: number | null;
  } | null;
  // `manual` is a SUBSET of `total`, not a fourth disjoint bucket: `total`
  // counts consolidated rows, which now include authored ones. Mined count is
  // `total - manual`.
  const hidden = hiddenConsolidatedCount(db, sets);
  return {
    total: (r?.total ?? 0) - hidden,
    hidden,
    pending: r?.pending ?? 0,
    vetoed: r?.vetoed ?? 0,
    manual: r?.manual ?? 0,
    agent: r?.agent ?? 0,
  };
}

/** Consolidated mined terms `sets` hides. Zero, with no query at all, on the fast path. */
function hiddenConsolidatedCount(db: Database, sets: GlossarySets): number {
  if (sets.fast) return 0;
  const mined = db
    .query(
      `SELECT term_key, definition_source FROM glossary_term
       WHERE status = 'consolidated'
         AND (definition_source IS NULL OR definition_source NOT IN ('manual', 'agent'))`,
    )
    .all() as Array<{ term_key: string; definition_source: string | null }>;
  return mined.filter((r) => !isRowVisible(db, r.term_key, r.definition_source, sets)).length;
}

/**
 * How many CONSOLIDATED terms carry a verbatim-snippet definition rather than
 * a model-consolidated one.
 *
 * Unlike `countByStatus` above, this has no `?? 0` fallback, and that is
 * deliberate rather than an oversight: `countByStatus` aggregates with
 * `SUM(CASE …)`, which genuinely returns NULL over zero rows. This query is a
 * bare `COUNT(*)` with no `GROUP BY` — it always returns exactly one row, and
 * `COUNT` (unlike `SUM`) never yields NULL, returning `0` over zero matches.
 * So `.get()` cannot return `null` and `n` cannot be null here; adding the
 * fallback back "for safety" would just re-introduce an unreachable branch.
 */
export function countSnippetSourced(db: Database, sets: GlossarySets): number {
  if (sets.fast) {
    return (
      db
        .query(
          `SELECT COUNT(*) AS n FROM glossary_term
           WHERE status = 'consolidated' AND definition_source = 'snippet'`,
        )
        .get() as { n: number }
    ).n;
  }
  // Slow path: only the snippet terms `countByStatus`'s `total` counts, so the brief's "N of M"
  // ratio can never read N > M (one existence check per consolidated snippet term).
  const rows = db
    .query(
      `SELECT term_key, definition_source FROM glossary_term
       WHERE status = 'consolidated' AND definition_source = 'snippet'`,
    )
    .all() as Array<{ term_key: string; definition_source: string | null }>;
  return rows.filter((r) => isRowVisible(db, r.term_key, r.definition_source, sets)).length;
}
