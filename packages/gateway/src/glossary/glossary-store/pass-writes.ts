/** The writes the glossary pass makes to a term it mined or consolidated. */

import type { Database } from "bun:sqlite";
import { dbRun } from "../../db/write.ts";
import type { CandidateForm, DefinitionSource, TermStats } from "../glossary-types.ts";

export function upsertCandidate(
  db: Database,
  c: {
    key: string;
    surface: string;
    form: CandidateForm;
    stats: TermStats;
    score: number;
    nowMs: number;
  },
): void {
  // ON CONFLICT deliberately leaves `status` untouched: a consolidated or
  // vetoed row must never be silently returned to the pending queue by a
  // later sighting of the same term.
  //
  // `display_term` is guarded for the same class of reason. Refreshing a
  // manual row's STATISTICS from a mined sighting is wanted; overwriting the
  // author's chosen surface form is not. The opposite policy lives in
  // `upsertManualTerm`, where the newest authored form must win — the two are
  // deliberately asymmetric and must not be unified into one helper.
  dbRun(
    db,
    `INSERT INTO glossary_term (
       term_key, display_term, status, doc_freq, service_spread, score, form,
       first_seen_at, last_seen_at, top_sources, updated_at
     ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(term_key) DO UPDATE SET
       display_term = CASE WHEN definition_source IN ('manual','agent')
                           THEN display_term ELSE excluded.display_term END,
       doc_freq = excluded.doc_freq,
       service_spread = excluded.service_spread, score = excluded.score,
       form = excluded.form, first_seen_at = excluded.first_seen_at,
       last_seen_at = excluded.last_seen_at, top_sources = excluded.top_sources,
       updated_at = excluded.updated_at`,
    [
      c.key,
      c.surface,
      c.stats.docFreq,
      c.stats.serviceSpread,
      c.score,
      c.form,
      c.stats.firstSeenAt,
      c.stats.lastSeenAt,
      JSON.stringify(c.stats.topSources),
      c.nowMs,
    ],
  );
}

/** False when nothing changed (no such row, or an owner-accepted agent row the pass must not touch). */
export function markConsolidated(
  db: Database,
  p: {
    termKey: string;
    definition: string;
    definitionSource: DefinitionSource;
    /**
     * Whether the definition was written while a non-remote-eligible source type contributed
     * (spec § 7.1). Required: every definition rewrite decides it afresh.
     */
    definitionLocal: boolean;
    synonyms: string[];
    nearMisses: string[];
    nowMs: number;
  },
): boolean {
  return (
    dbRun(
      db,
      `UPDATE glossary_term
     SET status = 'consolidated', definition = ?, definition_source = ?, definition_local = ?,
         synonyms = ?, near_misses = ?, consolidated_at = ?,
         stats_verified_at = ?, last_attempt_at = ?, updated_at = ?
     WHERE term_key = ? AND definition_source IS NOT 'agent'`,
      [
        p.definition,
        p.definitionSource,
        p.definitionLocal ? 1 : 0,
        JSON.stringify(p.synonyms),
        JSON.stringify(p.nearMisses),
        p.nowMs,
        p.nowMs,
        p.nowMs,
        p.nowMs,
        p.termKey,
      ],
    ).changes === 1
  );
}

/** False when nothing changed (no such row, or an owner-accepted agent row the pass must not touch). */
export function markVetoed(db: Database, termKey: string, nowMs: number): boolean {
  return (
    dbRun(
      db,
      "UPDATE glossary_term SET status = 'vetoed', updated_at = ? WHERE term_key = ? AND definition_source IS NOT 'agent'",
      [nowMs, termKey],
    ).changes === 1
  );
}

export function demoteTerm(db: Database, termKey: string, nowMs: number): void {
  dbRun(
    db,
    `UPDATE glossary_term
     SET status = 'pending', definition = NULL, definition_source = NULL,
         consolidated_at = NULL, updated_at = ?
     WHERE term_key = ? AND definition_source IS NOT 'agent'`,
    [nowMs, termKey],
  );
}

export function applyStats(
  db: Database,
  termKey: string,
  stats: TermStats,
  score: number,
  nowMs: number,
): void {
  dbRun(
    db,
    `UPDATE glossary_term
     SET doc_freq = ?, service_spread = ?, score = ?, first_seen_at = ?,
         last_seen_at = ?, top_sources = ?, stats_verified_at = ?, updated_at = ?
     WHERE term_key = ?`,
    [
      stats.docFreq,
      stats.serviceSpread,
      score,
      stats.firstSeenAt,
      stats.lastSeenAt,
      JSON.stringify(stats.topSources),
      nowMs,
      nowMs,
      termKey,
    ],
  );
}
