import type { Database } from "bun:sqlite";
import { dbExec, dbTransaction, escapeIdentifier } from "../../db/write.ts";
import {
  ARRIVAL_SEQ_TABLES,
  ARRIVAL_SEQ_V126_CONVERT_SQL,
  ITEM_ARRIVAL_V126_AFTER_SQL,
  ITEM_ARRIVAL_V126_BACKFILL_SQL,
  ITEM_ARRIVAL_V126_DESCRIPTION,
  ITEM_ARRIVAL_V126_TABLE_SQL,
} from "../item-arrival-v126-sql.ts";
import { recordMigration } from "./step-helpers.ts";

function hasColumn(db: Database, table: string, column: string): boolean {
  const probe = db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?");
  try {
    return probe.get(table, column) !== null;
  } finally {
    probe.finalize();
  }
}

/** V126 - `item_arrival`, and the place in it of each reader. */
export function migrateIndexedV125ToV126(db: Database, now: number): void {
  dbTransaction(db, () => {
    dbExec(db, ITEM_ARRIVAL_V126_TABLE_SQL);
    dbExec(db, ITEM_ARRIVAL_V126_BACKFILL_SQL);
    for (const sql of ITEM_ARRIVAL_V126_AFTER_SQL) dbExec(db, sql);
    for (const table of ARRIVAL_SEQ_TABLES) {
      if (hasColumn(db, table, "arrival_seq")) continue;
      dbExec(
        db,
        `ALTER TABLE ${escapeIdentifier(table)} ADD COLUMN arrival_seq INTEGER NOT NULL DEFAULT 0`,
      );
    }
    for (const sql of ARRIVAL_SEQ_V126_CONVERT_SQL) dbExec(db, sql);
    dbExec(db, "PRAGMA user_version = 126");
    recordMigration(db, 126, ITEM_ARRIVAL_V126_DESCRIPTION, now);
  });
}
