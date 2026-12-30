import type { Database } from "bun:sqlite";
import { dbRun } from "../db/write.ts";

const PREFIX = "sync_stopped_early:";
const MAX_REASON = 200;

/**
 * Keeps why the last successful run of a connector did not read its source to the end
 * (`SyncResult.truncated`), or removes the note when the run did. A connector that was removed while it
 * ran has no scheduler row, and gets no note.
 */
export function recordStoppedEarly(
  db: Database,
  serviceId: string,
  reason: string | undefined,
): void {
  const text = reason?.replaceAll("_", " ").trim().slice(0, MAX_REASON) ?? "";
  if (text === "") {
    clearStoppedEarly(db, serviceId);
    return;
  }
  dbRun(
    db,
    `INSERT OR REPLACE INTO _meta (key, value)
     SELECT ?, ? WHERE EXISTS (SELECT 1 FROM scheduler_state WHERE service_id = ?)`,
    [PREFIX + serviceId, text, serviceId],
  );
}

export function clearStoppedEarly(db: Database, serviceId: string): void {
  dbRun(db, "DELETE FROM _meta WHERE key = ?", [PREFIX + serviceId]);
}

/** The status field for that note; empty when the last run read everything. */
export function stoppedEarlyOf(db: Database, serviceId: string): { stoppedEarly?: string } {
  const row = db.query("SELECT value FROM _meta WHERE key = ?").get(PREFIX + serviceId) as {
    value: string;
  } | null;
  return row === null ? {} : { stoppedEarly: row.value };
}
