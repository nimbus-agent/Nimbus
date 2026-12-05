import type { Database } from "bun:sqlite";

import type { AnswerSource } from "../engine/types.ts";

/**
 * Read-only consent history over `audit_log` (Phase 8.5). Metadata only: the
 * audit id, the action type, the recorded decision, the validated
 * `answerSource` and the timestamp. `action_json` is read only inside SQLite
 * (to pull the one top-level key) and never reaches JavaScript.
 */

export const CONSENT_HISTORY_PAGE_MAX = 100;

export const RECORDED_ANSWER_SOURCES = [
  "human",
  "auto",
  "script",
  "unknown",
  "delegate",
  "remote",
] as const satisfies readonly AnswerSource[];

export type RecordedAnswerSource = (typeof RECORDED_ANSWER_SOURCES)[number];

export type ConsentDecisionStatus = "approved" | "rejected" | "standing_approved";

const DECISION_STATUSES: readonly ConsentDecisionStatus[] = [
  "approved",
  "rejected",
  "standing_approved",
];

export interface ConsentDecision {
  readonly auditId: number;
  readonly actionType: string;
  readonly decision: ConsentDecisionStatus;
  readonly answerSource: RecordedAnswerSource | null;
  readonly timestamp: number;
}

export interface ConsentHistoryPage {
  readonly decisions: readonly ConsentDecision[];
  readonly hasMore: boolean;
  readonly nextCursor: { readonly id: number } | null;
}

export interface ConsentHistoryQuery {
  readonly beforeId?: number;
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly decision?: ConsentDecisionStatus;
  readonly limit: number;
}

interface ConsentRow {
  readonly id: number;
  readonly action_type: string;
  readonly hitl_status: string;
  readonly timestamp: number;
  readonly answer_source: unknown;
}

/**
 * The statement, built in one place. The `IN` term is byte-equal to the
 * V114 partial index's WHERE and must stay a literal: bound parameters stop
 * SQLite proving the index applies. A decision filter is an extra AND.
 */
export function consentHistorySql(withDecision: boolean): string {
  const decisionTerm = withDecision ? "\n   AND hitl_status = ?" : "";
  return `SELECT id, action_type, hitl_status, timestamp,
       CASE WHEN json_valid(action_json)
            THEN json_extract(action_json, '$.answerSource') END AS answer_source
  FROM audit_log
 WHERE hitl_status IN ('approved','rejected','standing_approved')
   AND id < ?
   AND timestamp >= ? AND timestamp <= ?${decisionTerm}
 ORDER BY id DESC
 LIMIT ?`;
}

function narrowAnswerSource(value: unknown): RecordedAnswerSource | null {
  return RECORDED_ANSWER_SOURCES.find((s) => s === value) ?? null;
}

function narrowDecision(value: string): ConsentDecisionStatus | null {
  return DECISION_STATUSES.find((s) => s === value) ?? null;
}

function toDecision(row: ConsentRow): ConsentDecision | null {
  const decision = narrowDecision(row.hitl_status);
  if (decision === null) return null;
  return {
    auditId: row.id,
    actionType: row.action_type,
    decision,
    answerSource: narrowAnswerSource(row.answer_source),
    timestamp: row.timestamp,
  };
}

export function readConsentHistory(db: Database, q: ConsentHistoryQuery): ConsentHistoryPage {
  const bounds: (string | number)[] = [
    q.beforeId ?? Number.MAX_SAFE_INTEGER,
    q.sinceMs ?? 0,
    q.untilMs ?? Number.MAX_SAFE_INTEGER,
  ];
  if (q.decision !== undefined) bounds.push(q.decision);
  bounds.push(q.limit + 1);
  const rows = db
    .query<ConsentRow, (string | number)[]>(consentHistorySql(q.decision !== undefined))
    .all(...bounds);
  const hasMore = rows.length > q.limit;
  const decisions = rows
    .slice(0, q.limit)
    .map(toDecision)
    .filter((d): d is ConsentDecision => d !== null);
  const last = decisions.at(-1);
  return {
    decisions,
    hasMore,
    nextCursor: hasMore && last !== undefined ? { id: last.auditId } : null,
  };
}
