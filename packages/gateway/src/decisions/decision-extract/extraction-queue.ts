/** Stage two of the pass: extract each queued decision, by model or snippet, and corroborate it. */

import type { Database } from "bun:sqlite";
import { decisionRowId, mineableText, mineCues } from "../cue-mining.ts";
import { computeConfidence } from "../decision-confidence.ts";
import { corroborate, hasAdrEvidence } from "../decision-corroborate.ts";
import { type DecisionLlm, extractDecision } from "../decision-llm-adapter.ts";
import {
  markExtracted,
  markVetoed,
  recordAttempt,
  replaceEvidence,
  setConfidence,
} from "../decision-store.ts";
import type { DecisionRecord } from "../decision-types.ts";
import type { DecisionPassOptions } from "./pass-types.ts";

function serviceTypeOf(db: Database, itemId: string): string {
  const r = db.query("SELECT service, type FROM item WHERE id = ?").get(itemId) as {
    service: string;
    type: string;
  } | null;
  return r === null ? "unknown:unknown" : `${r.service}:${r.type}`;
}

function sentenceContext(db: Database, itemId: string): string {
  const r = db.query("SELECT title, body FROM item WHERE id = ?").get(itemId) as {
    title: string;
    body: string | null;
  } | null;
  return r === null ? "" : mineableText(r.title, r.body);
}

/** Recompute evidence + confidence for one extracted row. */
function corroboratePhase(
  db: Database,
  id: string,
  statement: string,
  opts: DecisionPassOptions,
): void {
  const row = db
    .query(
      "SELECT source_item_id, decided_at, cue_tier, rationale, alternatives FROM decision_record WHERE id = ?",
    )
    .get(id) as {
    source_item_id: string;
    decided_at: number;
    cue_tier: string;
    rationale: string | null;
    alternatives: string;
  } | null;
  if (row === null) return;

  const evidence = corroborate(db, {
    decisionId: id,
    sourceItemId: row.source_item_id,
    decidedAt: row.decided_at,
    statement,
    mapping: opts.mapping,
  });
  replaceEvidence(db, id, evidence);

  let alternativesCount = 0;
  try {
    const parsed: unknown = JSON.parse(row.alternatives);
    alternativesCount = Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    alternativesCount = 0;
  }

  const serviceType = serviceTypeOf(db, row.source_item_id);
  const scoredKind = opts.mapping.kindOf(serviceType) ?? null;
  const confidence = computeConfidence({
    tier: row.cue_tier as "heading" | "explicit" | "weak",
    serviceType,
    scoredKind,
    mapping: opts.mapping,
    evidenceKinds: evidence.map((e) => e.kind),
    hasRationale: row.rationale !== null,
    hasAlternatives: alternativesCount > 0,
  });
  setConfidence(db, id, confidence, hasAdrEvidence(evidence), opts.nowMs, scoredKind);
}

/** Snippet mode: the mined sentence IS the statement. No model, no alternatives. */
export function extractAsSnippet(
  db: Database,
  row: DecisionRecord,
  opts: DecisionPassOptions,
): void {
  const statement = row.cueText.length > 0 ? sentenceFor(db, row) : row.cueText;
  markExtracted(
    db,
    row.id,
    { statement, rationale: null, alternatives: [], extractionSource: "snippet" },
    opts.nowMs,
  );
  corroboratePhase(db, row.id, statement, opts);
}

/** Re-derives the mined sentence from the source item by matching the stored cue. */
function sentenceFor(db: Database, row: DecisionRecord): string {
  const text = sentenceContext(db, row.sourceItemId);
  for (const hit of mineCues(text)) {
    if (decisionRowId(row.sourceItemId, hit.normalized) === row.id) return hit.sentence;
  }
  return row.cueText;
}

async function extractOne(
  db: Database,
  row: DecisionRecord,
  llm: DecisionLlm,
  opts: DecisionPassOptions,
): Promise<"extracted" | "vetoed" | "failed" | "no-model"> {
  const sentence = sentenceFor(db, row);
  try {
    const outcome = await extractDecision(llm, sentence, sentenceContext(db, row.sourceItemId));
    if (outcome === null) {
      // No local model was available for this call — NOT a failure. The row
      // is left untouched here and falls back to the snippet path, so it
      // stays (or becomes) pending/snippet-sourced and is picked up again by
      // the upgrade reserve once a model is available. No `recordAttempt`:
      // that would apply backoff to a row that never actually got a model
      // opinion.
      extractAsSnippet(db, row, opts);
      return "no-model";
    }
    if (outcome.kind === "veto") {
      markVetoed(db, row.id, opts.nowMs);
      return "vetoed";
    }
    markExtracted(
      db,
      row.id,
      {
        statement: outcome.statement,
        rationale: outcome.rationale,
        alternatives: outcome.alternatives,
        extractionSource: "llm",
      },
      opts.nowMs,
    );
    corroboratePhase(db, row.id, outcome.statement, opts);
    return "extracted";
  } catch {
    // Unparseable output is NOT a veto — the row stays pending and retries with
    // backoff. Treating garbage as rejection would silently discard real
    // decisions whenever a local model has a bad day.
    recordAttempt(db, row.id, opts.nowMs);
    return "failed";
  }
}

/** The five per-pass counters, folded across both model-backed queues. */
export type PassTally = {
  extracted: number;
  vetoed: number;
  upgraded: number;
  failed: number;
  noModel: number;
};

/**
 * Drain ONE model-backed queue into `tally`.
 *
 * `successCounter` is the whole difference between the two queues: a pending
 * row the model extracts is an `extracted`; a snippet-sourced row the model
 * re-extracts is an `upgraded`. The no-model fallback follows from the same
 * distinction — `extractOne` has already written the snippet, so a PENDING row
 * genuinely became extracted this pass (counted in both `extracted` and
 * `noModel`, so `extracted` stays a true "rows extracted this pass" total
 * while `noModel` breaks out how many took the fallback), whereas an UPGRADE
 * row is still snippet-sourced and is therefore NOT an upgrade — only the
 * breakdown counter moves.
 */
export async function runModelQueue(
  db: Database,
  rows: readonly DecisionRecord[],
  llm: DecisionLlm,
  opts: DecisionPassOptions,
  tally: PassTally,
  successCounter: "extracted" | "upgraded",
): Promise<void> {
  for (const row of rows) {
    const r = await extractOne(db, row, llm, opts); // NOSONAR S9382: one LOCAL-model call per row - a local runtime queues concurrent requests while each provider fetch's fixed 120 s timeout keeps running, so a burst turns into timed-out attempts
    if (r === "extracted") tally[successCounter]++;
    else if (r === "no-model") {
      tally.noModel++;
      if (successCounter === "extracted") tally.extracted++;
    } else if (r === "vetoed") tally.vetoed++;
    else tally.failed++;
  }
}
