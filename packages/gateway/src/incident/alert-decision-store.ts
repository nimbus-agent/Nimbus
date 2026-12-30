import type { Database } from "bun:sqlite";

import { dbRun } from "../db/write.ts";

/**
 * The only writer of `incident_alert_decision` (V127, static D46(d)): what was decided about each critical
 * alert of a monitoring tool. The rule is `alert-decision.ts`, the step that applies it `alert-decider.ts`.
 */

export type AlertDecisionState = "waiting" | "joined" | "own" | "skipped";

export type AlertDecision = {
  readonly itemId: string;
  readonly state: AlertDecisionState;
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
  opened_at_ms: number;
  record_item_id: string | null;
  record_made_at_ms: number | null;
  created_at: number;
};

function decisionOfRow(r: Row): AlertDecision {
  return {
    itemId: r.item_id,
    state: r.state,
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

/**
 * A changed decision keeps when Nimbus first had to decide, unless that time lies in the future; its record has
 * to be made anew.
 */
export function storeDecision(
  db: Database,
  d: Omit<AlertDecision, "createdAtMs" | "recordMadeAtMs">,
  nowMs: number,
): void {
  dbRun(
    db,
    `INSERT INTO incident_alert_decision
       (item_id, state, opened_at_ms, record_item_id, decided_at_ms, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?5)
     ON CONFLICT (item_id) DO UPDATE SET state = ?2, opened_at_ms = ?3, record_item_id = ?4,
       record_made_at_ms = NULL, decided_at_ms = ?5,
       created_at = CASE WHEN created_at > ?5 THEN ?5 ELSE created_at END`,
    [d.itemId, d.state, d.openedAtMs, d.recordItemId, nowMs],
  );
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

/** The alerts whose record is that of `recordItemId` and does not show them yet. */
export function decisionsWaitingFor(db: Database, recordItemId: string): string[] {
  const rows = db
    .query(
      `SELECT item_id AS id FROM incident_alert_decision
        WHERE record_item_id = ? AND record_made_at_ms IS NULL`,
    )
    .all(recordItemId) as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * The record of `recordItemId` exists now for these alerts, which waited for it when its evidence was read. One
 * that the owner gave its own record meanwhile waits for that one.
 */
export function noteRecordMade(
  db: Database,
  recordItemId: string,
  itemIds: readonly string[],
  nowMs: number,
): void {
  dbRun(
    db,
    `UPDATE incident_alert_decision SET record_made_at_ms = ?
      WHERE record_item_id = ? AND item_id IN (SELECT value FROM json_each(?))`,
    [nowMs, recordItemId, JSON.stringify(itemIds)],
  );
}

/** The alerts that began in this time and have, or are about to have, a record of their own. */
export function alertsWithOwnRecord(db: Database, fromMs: number, toMs: number): Set<string> {
  const rows = db
    .query(
      `SELECT item_id AS id FROM incident_alert_decision
        WHERE state = 'own' AND opened_at_ms BETWEEN ? AND ?`,
    )
    .all(fromMs, toMs) as { id: string }[];
  return new Set(rows.map((r) => r.id));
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
