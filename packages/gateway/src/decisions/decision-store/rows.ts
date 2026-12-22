/** A stored decision and its evidence, mapped to the record the rest of the gateway sees. */

import type { Database } from "bun:sqlite";
import type { SourceKind } from "../../sources/source-kinds.ts";
import type {
  CueTier,
  DecisionEvidence,
  DecisionRecord,
  EvidenceKind,
  ExtractionSource,
} from "../decision-types.ts";

export type DecisionRow = {
  id: string;
  source_item_id: string;
  status: string;
  statement: string | null;
  rationale: string | null;
  alternatives: string;
  extraction_source: string | null;
  cue_tier: string;
  cue_text: string;
  priority: number;
  confidence: number;
  decided_at: number;
  has_adr: number;
  attempts: number;
  last_attempt_at: number;
  scored_kind: string | null;
};

type EvidenceRow = {
  decision_id: string;
  kind: string;
  entity_id: string | null;
  item_id: string | null;
  evidence_key: string;
  label: string;
  url: string | null;
  occurred_at: number | null;
};

/**
 * The TOTAL row identity for `decision_evidence` (V47 `evidence_key`).
 *
 * Keying the table on `label` was data loss: labels are item titles, two
 * distinct PRs can share one, and the `INSERT OR REPLACE` below would keep
 * only the last. `entityId` and `itemId` are the natural identities but both
 * are nullable (`source`/`adr` evidence carries no entity id; a future
 * evidence kind may carry neither), so neither alone can be a NOT NULL key.
 *
 * The prefixes are load-bearing: without them a graph entity id that happened
 * to equal an item id would alias, and a label that happened to equal an id
 * would alias too. `label:` last is a deterministic fallback, not a
 * preference — it restores exactly the old collision behaviour for the one
 * case where nothing better exists.
 */
export function evidenceKey(e: DecisionEvidence): string {
  if (e.entityId !== null) return `entity:${e.entityId}`;
  if (e.itemId !== null) return `item:${e.itemId}`;
  return `label:${e.label}`;
}

function parseStringArray(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function toRecord(r: DecisionRow, evidence: readonly DecisionEvidence[]): DecisionRecord {
  return {
    id: r.id,
    sourceItemId: r.source_item_id,
    status: r.status as DecisionRecord["status"],
    statement: r.statement,
    rationale: r.rationale,
    alternatives: parseStringArray(r.alternatives),
    extractionSource: r.extraction_source as ExtractionSource | null,
    cueTier: r.cue_tier as CueTier,
    cueText: r.cue_text,
    priority: r.priority,
    confidence: r.confidence,
    decidedAt: r.decided_at,
    hasAdr: r.has_adr === 1,
    attempts: r.attempts,
    lastAttemptAt: r.last_attempt_at,
    scoredKind: r.scored_kind as SourceKind | null,
    evidence,
  };
}

function evidenceFor(db: Database, ids: readonly string[]): Map<string, DecisionEvidence[]> {
  const out = new Map<string, DecisionEvidence[]>();
  if (ids.length === 0) return out;
  const ph = ids.map(() => "?").join(", ");
  const rows = db
    .query(`SELECT * FROM decision_evidence WHERE decision_id IN (${ph})`)
    .all(...ids) as EvidenceRow[];
  for (const r of rows) {
    const list = out.get(r.decision_id) ?? [];
    list.push({
      kind: r.kind as EvidenceKind,
      entityId: r.entity_id,
      itemId: r.item_id,
      label: r.label,
      url: r.url,
      occurredAt: r.occurred_at,
    });
    out.set(r.decision_id, list);
  }
  return out;
}

export function hydrate(db: Database, rows: DecisionRow[]): DecisionRecord[] {
  const ev = evidenceFor(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((r) => toRecord(r, ev.get(r.id) ?? []));
}
