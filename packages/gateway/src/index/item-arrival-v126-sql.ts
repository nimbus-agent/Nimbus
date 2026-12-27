import { escapeIdentifier } from "../db/write.ts";

/**
 * V126 - the order in which items arrived.
 *
 * Watchers and the glossary, decisions and pre-mortem passes kept their place by `item.modified_at`,
 * the item's own time. An item that arrives after the place has passed its time was never looked at:
 * an incident behind another connector's sync, a new connector's whole history. `item_arrival.seq`
 * grows with each new or changed item, whatever its time.
 *
 * Triggers keep it, so no writer of `item` can forget to. A re-sync that changes nothing gives no new
 * number. DELETE then INSERT, not INSERT OR REPLACE: the conflict policy of the outer statement
 * replaces the one inside a trigger. AUTOINCREMENT never gives a number out twice.
 */
export const ITEM_ARRIVAL_V126_DESCRIPTION = "item arrival order";

export const ITEM_ARRIVAL_V126_TABLE_SQL = `CREATE TABLE IF NOT EXISTS item_arrival (
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id TEXT NOT NULL UNIQUE,
  service TEXT NOT NULL,
  type    TEXT NOT NULL
)`;

/** In the order the old cursors walked, so that each of them has one exact number. */
export const ITEM_ARRIVAL_V126_BACKFILL_SQL = `INSERT OR IGNORE INTO item_arrival (item_id, service, type)
  SELECT id, service, type FROM item ORDER BY modified_at, id`;

/** What a watcher fired for, each time of an item by itself: a late write can bring an older one back. */
const WATCHER_FIRED_ITEM_V126_SQL = `CREATE TABLE IF NOT EXISTS watcher_fired_item (
  watcher_id  TEXT NOT NULL REFERENCES watcher(id) ON DELETE CASCADE,
  item_id     TEXT NOT NULL,
  modified_at INTEGER NOT NULL,
  PRIMARY KEY (watcher_id, item_id, modified_at)
)`;

const RENUMBER = `DELETE FROM item_arrival WHERE item_id = NEW.id;
    INSERT INTO item_arrival (item_id, service, type) VALUES (NEW.id, NEW.service, NEW.type);`;

/** After the backfill: the indexes are built once, and the triggers see only later writes. */
export const ITEM_ARRIVAL_V126_AFTER_SQL: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_item_arrival_service_type ON item_arrival(service, type, seq)`,
  `CREATE INDEX IF NOT EXISTS idx_item_arrival_type ON item_arrival(type, seq)`,
  WATCHER_FIRED_ITEM_V126_SQL,
  `CREATE INDEX IF NOT EXISTS idx_watcher_fired_item_item ON watcher_fired_item(item_id)`,
  `CREATE TRIGGER IF NOT EXISTS item_arrival_insert AFTER INSERT ON item BEGIN
    ${RENUMBER}
  END`,
  `CREATE TRIGGER IF NOT EXISTS item_arrival_update
    AFTER UPDATE OF title, body, modified_at, metadata, type, service ON item
    WHEN OLD.modified_at IS NOT NEW.modified_at OR OLD.metadata IS NOT NEW.metadata
      OR OLD.title IS NOT NEW.title OR OLD.body IS NOT NEW.body
      OR OLD.type IS NOT NEW.type OR OLD.service IS NOT NEW.service
  BEGIN
    ${RENUMBER}
  END`,
  `CREATE TRIGGER IF NOT EXISTS item_arrival_delete AFTER DELETE ON item BEGIN
    DELETE FROM item_arrival WHERE item_id = OLD.id;
    DELETE FROM watcher_fired_item WHERE item_id = OLD.id;
  END`,
];

/** The tables that keep a place. */
export const ARRIVAL_SEQ_TABLES = [
  "decision_pass_state",
  "glossary_pass_state",
  "premortem_pass_state",
  "source_catchup_state",
  "watcher",
] as const;

function convert(table: (typeof ARRIVAL_SEQ_TABLES)[number]): string {
  const t = escapeIdentifier(table);
  return `UPDATE ${t} SET arrival_seq = COALESCE((
    SELECT a.seq FROM item i JOIN item_arrival a ON a.item_id = i.id
     WHERE (i.modified_at, i.id) <= (${t}.watermark_ms, ${t}.watermark_id)
     ORDER BY i.modified_at DESC, i.id DESC LIMIT 1), 0)
  WHERE watermark_ms <> 0 OR watermark_id <> ''`;
}

/** Each pass goes on where it was; a watcher starts at the newest item, so it announces nothing old. */
export const ARRIVAL_SEQ_V126_CONVERT_SQL: readonly string[] = [
  convert("decision_pass_state"),
  convert("glossary_pass_state"),
  convert("premortem_pass_state"),
  convert("source_catchup_state"),
  "UPDATE watcher SET arrival_seq = COALESCE((SELECT MAX(seq) FROM item_arrival), 0)",
];
