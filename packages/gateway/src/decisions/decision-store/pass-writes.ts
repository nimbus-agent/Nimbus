/** What the decision pass takes from the queue and writes back. */

import type { Database } from "bun:sqlite";
import { dbRun, dbTransaction } from "../../db/write.ts";
import type { SourceKind } from "../../sources/source-kinds.ts";
import { type SourceMapping, sourceFilterSql } from "../../sources/source-mapping.ts";
import type {
  CueTier,
  DecisionEvidence,
  DecisionRecord,
  ExtractionSource,
} from "../decision-types.ts";
import { type DecisionRow, evidenceKey, hydrate } from "./rows.ts";

export interface CandidateInsert {
  readonly id: string;
  readonly sourceItemId: string;
  readonly cueTier: CueTier;
  readonly cueText: string;
  readonly priority: number;
  readonly decidedAt: number;
  readonly nowMs: number;
}

/**
 * Upsert, not insert. Re-scanning an unchanged item re-derives the same
 * content-based id, and this must not resurrect a `vetoed` row or reset an
 * `extracted` one — so the conflict clause touches only the mined fields.
 */
export function upsertCandidate(db: Database, c: CandidateInsert): void {
  dbRun(
    db,
    `INSERT INTO decision_record
       (id, source_item_id, status, cue_tier, cue_text, priority, decided_at, updated_at)
     VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       cue_tier   = excluded.cue_tier,
       cue_text   = excluded.cue_text,
       priority   = excluded.priority,
       decided_at = excluded.decided_at,
       updated_at = excluded.updated_at`,
    [c.id, c.sourceItemId, c.cueTier, c.cueText, c.priority, c.decidedAt, c.nowMs],
  );
}

/**
 * The model-work queues' filter: a row whose source is no longer in the effective decisions set
 * is not sent to the model (it stays as it is and resumes if the type is mapped again). A row
 * whose source item is gone passes through, as before. Joined as `item i` on the record `d`.
 */
export function pendingWorkFilter(mapping: SourceMapping): { sql: string; params: string[] } {
  const f = sourceFilterSql(mapping.typesFor("decisions"), "i");
  return { sql: `(i.id IS NULL OR ${f.sql})`, params: f.params };
}

export function selectPendingByPriority(
  db: Database,
  limit: number,
  cooldownBeforeMs: number,
  mapping: SourceMapping,
): DecisionRecord[] {
  const f = pendingWorkFilter(mapping);
  const rows = db
    .query(
      `SELECT d.* FROM decision_record d
         LEFT JOIN item i ON i.id = d.source_item_id
        WHERE d.status = 'pending' AND d.last_attempt_at <= ? AND ${f.sql}
        ORDER BY d.priority DESC, d.decided_at DESC, d.id ASC
        LIMIT ?`,
    )
    .all(cooldownBeforeMs, ...f.params, limit) as DecisionRow[];
  return hydrate(db, rows);
}

export function selectSnippetUpgrades(
  db: Database,
  limit: number,
  mapping: SourceMapping,
): DecisionRecord[] {
  const f = pendingWorkFilter(mapping);
  const rows = db
    .query(
      `SELECT d.* FROM decision_record d
         LEFT JOIN item i ON i.id = d.source_item_id
        WHERE d.status = 'extracted' AND d.extraction_source = 'snippet' AND ${f.sql}
        ORDER BY d.last_attempt_at ASC, d.id ASC
        LIMIT ?`,
    )
    .all(...f.params, limit) as DecisionRow[];
  return hydrate(db, rows);
}

export function markVetoed(db: Database, id: string, nowMs: number): void {
  dbRun(
    db,
    `UPDATE decision_record
        SET status = 'vetoed', attempts = attempts + 1,
            last_attempt_at = ?, updated_at = ?
      WHERE id = ?`,
    [nowMs, nowMs, id],
  );
}

export function markExtracted(
  db: Database,
  id: string,
  fields: {
    statement: string;
    rationale: string | null;
    alternatives: readonly string[];
    extractionSource: ExtractionSource;
  },
  nowMs: number,
): void {
  dbRun(
    db,
    `UPDATE decision_record
        SET status = 'extracted', statement = ?, rationale = ?, alternatives = ?,
            extraction_source = ?, attempts = attempts + 1,
            last_attempt_at = ?, updated_at = ?
      WHERE id = ?`,
    [
      fields.statement,
      fields.rationale,
      JSON.stringify([...fields.alternatives]),
      fields.extractionSource,
      nowMs,
      nowMs,
      id,
    ],
  );
}

/** Records a failed attempt without changing status — the backoff input. */
export function recordAttempt(db: Database, id: string, nowMs: number): void {
  dbRun(
    db,
    `UPDATE decision_record
        SET attempts = attempts + 1, last_attempt_at = ?, updated_at = ?
      WHERE id = ?`,
    [nowMs, nowMs, id],
  );
}

export function replaceEvidence(db: Database, id: string, ev: readonly DecisionEvidence[]): void {
  dbTransaction(db, () => {
    dbRun(db, "DELETE FROM decision_evidence WHERE decision_id = ?", [id]);
    for (const e of ev) {
      dbRun(
        db,
        `INSERT OR REPLACE INTO decision_evidence
           (decision_id, kind, entity_id, item_id, evidence_key, label, url, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, e.kind, e.entityId, e.itemId, evidenceKey(e), e.label, e.url, e.occurredAt],
      );
    }
  });
}

export function setConfidence(
  db: Database,
  id: string,
  confidence: number,
  hasAdr: boolean,
  nowMs: number,
  /** The kind `confidence` was scored under (`null`: the source's type is not mapped). */
  scoredKind: SourceKind | null,
): void {
  dbRun(
    db,
    `UPDATE decision_record
        SET confidence = ?, has_adr = ?, scored_kind = ?, stats_verified_at = ?, updated_at = ?
      WHERE id = ?`,
    [confidence, hasAdr ? 1 : 0, scoredKind, nowMs, nowMs, id],
  );
}
