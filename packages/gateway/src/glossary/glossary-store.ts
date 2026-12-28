import type { Database } from "bun:sqlite";

import { dbRun } from "../db/write.ts";
import type { DefinitionSource, GlossaryStatus, TermStats } from "./glossary-types.ts";

export {
  clearGlossary,
  type GlossaryPassState,
  readPassState,
  writePassState,
} from "./glossary-store/pass-state.ts";
export {
  applyStats,
  demoteTerm,
  markConsolidated,
  markVetoed,
  upsertCandidate,
} from "./glossary-store/pass-writes.ts";
export {
  countByStatus,
  countSnippetSourced,
  effectiveView,
  findBySynonym,
  getTerm,
  listAllKeys,
  listConsolidated,
  listVisibleConsolidated,
} from "./glossary-store/reads.ts";
export {
  computeTermStats,
  hasEffectiveOccurrence,
  isRowVisible,
  NEAR_MISS_POOL,
} from "./glossary-store/term-stats.ts";
export {
  recordAttempt,
  retryCooldownMs,
  selectPendingBatch,
  selectSnippetUpgradeBatch,
  selectStaleForRecheck,
} from "./glossary-store/work-queues.ts";

/**
 * Writes an authored term straight to `consolidated`.
 *
 * There is nothing to consolidate — the human supplied the definition — so
 * these rows never enter the pending queue, never consume a slot of
 * `max_new_terms_per_pass`, and never cost a model call.
 *
 * `display_term = excluded.display_term` is UNCONDITIONAL here, which is the
 * exact opposite of `upsertCandidate`'s policy for a manual row. That is
 * deliberate and the two must not be unified: an author who restyles `CDR` to
 * `CDRs` in config is explicitly changing the surface form, while a mined
 * sighting must never overwrite it. One rule: the authored form beats a mined
 * one, and the newest authored form beats an older authored one.
 *
 * Taking over an agent row clears its ownership (`capture_id = NULL`), so revoking that capture
 * later cannot delete the owner's manual term.
 *
 * `status = 'consolidated'` is likewise UNCONDITIONAL, so authoring a key
 * that collides with a `vetoed` row takes it over — author intent wins. This
 * is correct, not merely tolerated: a manual row can never itself *become*
 * vetoed (`markVetoed` is reachable only from batches that structurally
 * exclude manual rows — see `glossary-extract.ts`), so there is no case where
 * this upsert needs to preserve a prior veto the way `upsertCandidate` guards
 * `display_term`.
 */
export function upsertManualTerm(
  db: Database,
  p: {
    termKey: string;
    displayTerm: string;
    definition: string;
    synonyms: string[];
    nearMisses: string[];
    stats: TermStats;
    score: number;
    nowMs: number;
  },
): void {
  dbRun(
    db,
    `INSERT INTO glossary_term (
       term_key, display_term, status, definition, definition_source,
       doc_freq, service_spread, score, first_seen_at, last_seen_at,
       top_sources, synonyms, near_misses, consolidated_at,
       stats_verified_at, updated_at, definition_local
     ) VALUES (?, ?, 'consolidated', ?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(term_key) DO UPDATE SET
       display_term = excluded.display_term,
       status = 'consolidated',
       definition = excluded.definition,
       definition_source = 'manual',
       definition_local = 0,
       doc_freq = excluded.doc_freq,
       service_spread = excluded.service_spread,
       score = excluded.score,
       first_seen_at = excluded.first_seen_at,
       last_seen_at = excluded.last_seen_at,
       top_sources = excluded.top_sources,
       synonyms = excluded.synonyms,
       near_misses = excluded.near_misses,
       consolidated_at = excluded.consolidated_at,
       stats_verified_at = excluded.stats_verified_at,
       updated_at = excluded.updated_at,
       capture_id = NULL`,
    [
      p.termKey,
      p.displayTerm,
      p.definition,
      p.stats.docFreq,
      p.stats.serviceSpread,
      p.score,
      p.stats.firstSeenAt,
      p.stats.lastSeenAt,
      JSON.stringify(p.stats.topSources),
      JSON.stringify(p.synonyms),
      JSON.stringify(p.nearMisses),
      p.nowMs,
      p.nowMs,
      p.nowMs,
    ],
  );
}

/** Every row currently sourced from `[glossary.terms]`. */
export function listManualKeys(db: Database): string[] {
  const rows = db
    .query("SELECT term_key FROM glossary_term WHERE definition_source = 'manual'")
    .all() as Array<{ term_key: string }>;
  return rows.map((r) => r.term_key);
}

export interface AgentTermUpsert {
  readonly termKey: string;
  readonly displayTerm: string;
  readonly definition: string;
  readonly synonyms: readonly string[];
  readonly captureId: string;
  readonly stats: TermStats;
  readonly score: number;
  readonly nowMs: number;
}

/**
 * The ONLY writer of a `definition_source = 'agent'` row (static D32(d): callable only from
 * `mcp-sink/capture-native.ts`). Takes over an llm/snippet/agent row (the newer accepted definition
 * wins and OWNERSHIP moves, spec 5.2), and a model-`vetoed` row too (status becomes
 * `consolidated`): a veto is the local model's classification, and the owner's explicit accept
 * overrides it. Never a manual one; the owner's config wins. The accept precondition refuses a
 * manual row first; this WHERE is the second door.
 * Never projected: `nimbus:glossary_term` embeds remotely when a key is set, and agent text must
 * not (spec criterion 5) - the capture item is what search finds.
 *
 * @returns false when a manual row holds the key (nothing written).
 */
export function upsertAgentTerm(db: Database, p: AgentTermUpsert): boolean {
  const seen = p.stats.docFreq > 0;
  return (
    dbRun(
      db,
      `INSERT INTO glossary_term (
         term_key, display_term, status, definition, definition_source, doc_freq, service_spread,
         score, form, first_seen_at, last_seen_at, top_sources, synonyms, near_misses,
         consolidated_at, stats_verified_at, updated_at, capture_id
       ) VALUES (?, ?, 'consolidated', ?, 'agent', ?, ?, ?, 'phrase', ?, ?, ?, ?, '[]', ?, ?, ?, ?)
       ON CONFLICT(term_key) DO UPDATE SET
         display_term = excluded.display_term, status = 'consolidated',
         definition = excluded.definition, definition_source = 'agent',
         doc_freq = excluded.doc_freq, service_spread = excluded.service_spread,
         score = excluded.score, first_seen_at = excluded.first_seen_at,
         last_seen_at = excluded.last_seen_at, top_sources = excluded.top_sources,
         synonyms = excluded.synonyms, consolidated_at = excluded.consolidated_at,
         stats_verified_at = excluded.stats_verified_at, updated_at = excluded.updated_at,
         capture_id = excluded.capture_id
       WHERE glossary_term.definition_source IS NOT 'manual'`,
      [
        p.termKey,
        p.displayTerm,
        p.definition,
        p.stats.docFreq,
        p.stats.serviceSpread,
        p.score,
        seen ? p.stats.firstSeenAt : p.nowMs,
        seen ? p.stats.lastSeenAt : p.nowMs,
        JSON.stringify(p.stats.topSources),
        JSON.stringify(p.synonyms),
        p.nowMs,
        p.nowMs,
        p.nowMs,
        p.captureId,
      ],
    ).changes === 1
  );
}

/** Deletes the row only while THIS capture still owns it (a later accept or a manual takeover moves ownership). */
export function deleteAgentTerm(db: Database, termKey: string, captureId: string): boolean {
  return (
    dbRun(
      db,
      "DELETE FROM glossary_term WHERE term_key = ? AND capture_id = ? AND definition_source = 'agent'",
      [termKey, captureId],
    ).changes === 1
  );
}

export function termOwnership(
  db: Database,
  termKey: string,
): {
  status: GlossaryStatus;
  definitionSource: DefinitionSource | null;
  captureId: string | null;
} | null {
  const r = db
    .query("SELECT status, definition_source, capture_id FROM glossary_term WHERE term_key = ?")
    .get(termKey) as {
    status: string;
    definition_source: string | null;
    capture_id: string | null;
  } | null;
  if (r === null) return null;
  return {
    status: r.status as GlossaryStatus,
    definitionSource: r.definition_source as DefinitionSource | null,
    captureId: r.capture_id,
  };
}
