/**
 * V127 - what was decided about each critical alert of a monitoring tool: it waits for a page, joined another
 * record, has its own, or is left alone. Written only by `incident/alert-decision-store.ts` (static D46(d)).
 *
 * `record_item_id` is the item whose record it is: the alert itself, or the page or alert it joined.
 * `record_made_at_ms` is null until that record exists, so one that failed is tried again and one that
 * retention deleted is not made again. The row goes with the alert's item.
 *
 * Alerts that were over before this table existed get no record: `_meta` keeps the moment.
 */
export const INCIDENT_ALERT_DECISION_V127_DESCRIPTION =
  "incident engine: what was decided about each monitoring alert";

export const INCIDENT_ALERT_DECISION_V127_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS incident_alert_decision (
  item_id           TEXT PRIMARY KEY,
  state             TEXT NOT NULL CHECK (state IN ('waiting','joined','own','skipped')),
  opened_at_ms      INTEGER NOT NULL,
  record_item_id    TEXT,
  record_made_at_ms INTEGER,
  decided_at_ms     INTEGER NOT NULL,
  created_at        INTEGER NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS idx_incident_alert_decision_record
     ON incident_alert_decision(record_item_id)`,
  `CREATE INDEX IF NOT EXISTS idx_incident_alert_decision_state
     ON incident_alert_decision(state, opened_at_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_incident_alert_decision_due
     ON incident_alert_decision(record_item_id, opened_at_ms)
     WHERE record_item_id IS NOT NULL AND record_made_at_ms IS NULL`,
  `CREATE TRIGGER IF NOT EXISTS trg_incident_alert_decision_item_delete AFTER DELETE ON item
BEGIN
  DELETE FROM incident_alert_decision WHERE item_id = OLD.id;
END`,
  `INSERT OR IGNORE INTO _meta (key, value)
     VALUES ('incident_alert_decisions_since_ms', CAST(unixepoch() * 1000 AS TEXT))`,
];
