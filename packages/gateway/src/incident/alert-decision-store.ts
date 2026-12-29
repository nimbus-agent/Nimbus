import type { Database } from "bun:sqlite";

import { dbRun } from "../db/write.ts";
import { CONCURRENT_WINDOW_MS } from "./lanes/caps.ts";

/**
 * The only writer of `incident_alert_decision` (V127, static D46(d)): what was decided about each critical
 * alert of a monitoring tool. The rule is `alert-decision.ts`, the step that applies it `alert-decider.ts`.
 */

export type AlertDecisionState = "waiting" | "joined" | "own" | "skipped";

export type AlertDecision = {
  readonly itemId: string;
  readonly state: AlertDecisionState;
  readonly boundService: string | null;
  readonly openedAtMs: number;
  /** The item whose record it is: the alert itself, or what it joined. */
  readonly recordItemId: string | null;
  /** Null until that record exists. */
  readonly recordMadeAtMs: number | null;
  /** When Nimbus first had to decide, by this computer's clock. */
  readonly createdAtMs: number;
};

type Row = {
  item_id: string;
  state: AlertDecisionState;
  bound_service: string | null;
  opened_at_ms: number;
  record_item_id: string | null;
  record_made_at_ms: number | null;
  created_at: number;
};

function decisionOfRow(r: Row): AlertDecision {
  return {
    itemId: r.item_id,
    state: r.state,
    boundService: r.bound_service,
    openedAtMs: r.opened_at_ms,
    recordItemId: r.record_item_id,
    recordMadeAtMs: r.record_made_at_ms,
    createdAtMs: r.created_at,
  };
}

export function decisionOf(db: Database, itemId: string): AlertDecision | null {
  const row = db
    .query("SELECT * FROM incident_alert_decision WHERE item_id = ?")
    .get(itemId) as Row | null;
  return row === null ? null : decisionOfRow(row);
}

/** A changed decision keeps when the alert was first seen; its record has to be made anew. */
export function storeDecision(
  db: Database,
  d: Omit<AlertDecision, "createdAtMs" | "recordMadeAtMs">,
  nowMs: number,
): void {
  dbRun(
    db,
    `INSERT INTO incident_alert_decision
       (item_id, state, bound_service, opened_at_ms, record_item_id, decided_at_ms, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
     ON CONFLICT (item_id) DO UPDATE SET state = ?2, bound_service = ?3, opened_at_ms = ?4,
       record_item_id = ?5, record_made_at_ms = NULL, decided_at_ms = ?6`,
    [d.itemId, d.state, d.boundService, d.openedAtMs, d.recordItemId, nowMs],
  );
}

/** Alerts of `service` with a record of their own that began within 30 minutes of `atMs`, oldest first. */
export function ownAlertsNear(db: Database, service: string, atMs: number): AlertDecision[] {
  const rows = db
    .query(
      `SELECT * FROM incident_alert_decision
        WHERE bound_service = ? AND opened_at_ms BETWEEN ? AND ? AND state = 'own'
        ORDER BY opened_at_ms, item_id`,
    )
    .all(service, atMs - CONCURRENT_WINDOW_MS, atMs + CONCURRENT_WINDOW_MS) as Row[];
  return rows.map(decisionOfRow);
}

/** The items whose record was decided on and does not exist yet, the oldest alert first. */
export function recordsStillToMake(db: Database): string[] {
  const rows = db
    .query(
      `SELECT record_item_id AS id FROM incident_alert_decision
        WHERE record_item_id IS NOT NULL AND record_made_at_ms IS NULL
        GROUP BY record_item_id ORDER BY MIN(opened_at_ms), record_item_id`,
    )
    .all() as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * The record of `recordItemId` exists now, for every alert that points at it. The alert that opened it also
 * takes over the service it is bound to: a link that was added later must be found by the next alert.
 */
export function noteRecordMade(
  db: Database,
  recordItemId: string,
  boundService: string | null,
  nowMs: number,
): void {
  dbRun(
    db,
    `UPDATE incident_alert_decision
        SET record_made_at_ms = ?2, bound_service = CASE WHEN item_id = ?1 THEN ?3 ELSE bound_service END
      WHERE record_item_id = ?1`,
    [recordItemId, nowMs, boundService],
  );
}

/** Its item left the index: the alerts that joined it stay joined, without a record. */
export function forgetRecordItem(db: Database, recordItemId: string): void {
  dbRun(db, "UPDATE incident_alert_decision SET record_item_id = NULL WHERE record_item_id = ?", [
    recordItemId,
  ]);
}

/**
 * After an owner erasure of `service`: no id of it stays in the rows of other tools' alerts, and the other
 * records that were erased for quoting it are made again without it.
 */
export function settleDecisionsAfterErasure(
  db: Database,
  service: string,
  erasedItemIds: readonly string[],
): void {
  dbRun(
    db,
    `UPDATE incident_alert_decision SET record_item_id = NULL
      WHERE substr(record_item_id, 1, length(?1) + 1) = ?1 || ':'`,
    [service],
  );
  dbRun(
    db,
    `UPDATE incident_alert_decision SET record_made_at_ms = NULL
      WHERE record_item_id IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(erasedItemIds)],
  );
}

/** Since when alerts are decided on: one that was over before gets no record. */
export function decisionsSinceMs(db: Database): number {
  const row = db
    .query("SELECT value FROM _meta WHERE key = 'incident_alert_decisions_since_ms'")
    .get() as { value: string } | null;
  return Number(row?.value ?? 0);
}
