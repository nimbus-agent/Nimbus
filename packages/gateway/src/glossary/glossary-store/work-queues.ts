/** Which terms the consolidation pass takes next, and the record of each attempt. */

import type { Database } from "bun:sqlite";
import { dbRun } from "../../db/write.ts";
import type { GlossarySets, GlossaryTerm } from "../glossary-types.ts";
import { type Row, toTerm } from "./rows.ts";
import { type QueuePage, selectVisible } from "./term-stats.ts";

/** Exponential backoff, capped at 24 h, so a permanently-failing term steps aside. */
export function retryCooldownMs(attempts: number, baseMs: number): number {
  if (attempts <= 0) return 0;
  const DAY_MS = 24 * 60 * 60 * 1000;
  return Math.min(DAY_MS, baseMs * 2 ** (attempts - 1));
}

export function selectPendingBatch(
  db: Database,
  limit: number,
  opts: { nowMs: number; retryBaseCooldownMs: number; minDocFreq: number },
  sets: GlossarySets,
): GlossaryTerm[] {
  // Selects across the WHOLE table, not just this pass's discoveries: a
  // high-scoring candidate deferred by the cap three passes ago must still
  // reach consolidation.
  //
  // The backoff filter is what stops head-of-line blocking. Ordering is by
  // score, and a failed consolidation stays `pending`, so without this the
  // top-scoring failures would monopolise every batch forever. Some failures
  // never succeed (snippet mode with no full-sentence mention), so this is
  // starvation by construction rather than a rare race.
  //
  // `doc_freq >= min_doc_freq` keeps a below-floor demotion (`glossary-reconcile.ts`)
  // out of the batch: without it, a term the sweep just demoted at a
  // sub-floor doc_freq is re-selected on the very next pass and re-projected
  // from its single surviving source, contradicting §5.5's "sits pending
  // below the floor and never reaches the index again."
  const sql = `SELECT * FROM glossary_term
       WHERE status = 'pending'
         AND doc_freq >= ?
         AND (
           attempts = 0
           OR last_attempt_at + MIN(86400000, ? * (1 << (attempts - 1))) <= ?
         )
       ORDER BY score DESC, term_key ASC
       LIMIT ? OFFSET ?`;
  const page: QueuePage = (n, offset) =>
    db.query(sql).all(opts.minDocFreq, opts.retryBaseCooldownMs, opts.nowMs, n, offset) as Row[];
  return selectVisible(db, limit, sets, page).map(toTerm);
}

/**
 * Consolidated terms whose definition is a verbatim snippet, due for an
 * LLM re-consolidation.
 *
 * This function returns matching rows unconditionally — it has no
 * LLM-availability check. Gating the call on LLM availability is the
 * caller's responsibility: with no LLM configured, an "upgrade" would just
 * re-derive the same snippet from the same sources, so a caller must not
 * invoke this batch (or must no-op on its results) when no LLM is available.
 *
 * `ORDER BY last_attempt_at ASC` rotates round-robin so a large snippet
 * population drains fairly, and the backoff clause — the same shape
 * `selectPendingBatch` uses, so `retryCooldownMs` stays the single definition
 * of the curve — keeps a repeatedly-failing term to one attempt per 24 h
 * instead of letting it hold a reserved slot every pass.
 *
 * The `limit <= 0` guard exists because SQLite treats `LIMIT -1` as UNLIMITED,
 * not as "no rows". The current caller always passes a positive budget, so this
 * is defence-in-depth — but the natural way to write a caller is by
 * subtraction, and the failure it prevents (consolidating the entire snippet
 * population in one pass) is silent and expensive.
 */
export function selectSnippetUpgradeBatch(
  db: Database,
  limit: number,
  opts: { nowMs: number; retryBaseCooldownMs: number },
  sets: GlossarySets,
): GlossaryTerm[] {
  if (limit <= 0) return [];
  const sql = `SELECT * FROM glossary_term
       WHERE status = 'consolidated' AND definition_source = 'snippet'
         AND (
           attempts = 0
           OR last_attempt_at + MIN(86400000, ? * (1 << (attempts - 1))) <= ?
         )
       ORDER BY last_attempt_at ASC, score DESC, term_key ASC
       LIMIT ? OFFSET ?`;
  const page: QueuePage = (n, offset) =>
    db.query(sql).all(opts.retryBaseCooldownMs, opts.nowMs, n, offset) as Row[];
  return selectVisible(db, limit, sets, page).map(toTerm);
}

/** Records a failed consolidation so the backoff above takes effect. */
export function recordAttempt(db: Database, termKey: string, nowMs: number): void {
  dbRun(
    db,
    `UPDATE glossary_term
     SET attempts = attempts + 1, last_attempt_at = ?, updated_at = ?
     WHERE term_key = ?`,
    [nowMs, nowMs, termKey],
  );
}

/**
 * Terms due for re-verification.
 *
 * `verifiedBefore` keeps the sweep from re-checking a term that was verified
 * minutes ago: the pass fires after every connector sync, and re-running ~100
 * FTS queries each time buys nothing when the last check is fresh. With a
 * 12 h cooldown the sweep is a no-op on most passes and still reaches full
 * coverage daily.
 */
export function selectStaleForRecheck(
  db: Database,
  limit: number,
  verifiedBefore: number,
): GlossaryTerm[] {
  const rows = db
    .query(
      `SELECT * FROM glossary_term
       WHERE status = 'consolidated' AND stats_verified_at < ?
       ORDER BY stats_verified_at ASC LIMIT ?`,
    )
    .all(verifiedBefore, limit) as Row[];
  return rows.map(toTerm);
}
