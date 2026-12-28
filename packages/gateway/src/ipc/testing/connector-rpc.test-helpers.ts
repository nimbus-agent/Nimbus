import { Database } from "bun:sqlite";
import { LocalIndex } from "../../index/local-index.ts";

export function makeIndex(): LocalIndex {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const idx = new LocalIndex(db);
  db.run(
    `INSERT INTO scheduler_state
       (service_id, cursor, interval_ms, last_sync_at, next_sync_at, status, error_msg, consecutive_failures, paused)
     VALUES ('github', NULL, 60000, NULL, ?, 'ok', NULL, 0, 0)`,
    [Date.now()],
  );
  return idx;
}
