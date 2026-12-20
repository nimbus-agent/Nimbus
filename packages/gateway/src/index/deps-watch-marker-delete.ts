/**
 * Deleting deps-watch markers (V117) with their items (Phase 12 slice 8). The item-store delete paths and
 * `nimbus data delete` call these, so they live in `index/` and no index or command module imports the marker store.
 * Inserts and updates stay in `agents/_lib/deps-watch-store.ts`, the one writer of a marker's content (W1).
 */
import type { Database } from "bun:sqlite";

import { dbRun } from "../db/write.ts";

const CHUNK = 400;

/** Delete the markers of the given items (the item-store's per-item delete path). */
export function deleteDepsWatchMarkersForItems(db: Database, itemIds: readonly string[]): void {
  for (let i = 0; i < itemIds.length; i += CHUNK) {
    const chunk = itemIds.slice(i, i + CHUNK);
    dbRun(
      db,
      `DELETE FROM deps_watch_marker WHERE item_id IN (${chunk.map(() => "?").join(",")})`,
      chunk,
    );
  }
}

/** Delete the markers of every item of a service (an owner erasure); call before the items go. */
export function deleteDepsWatchMarkersForService(db: Database, service: string): void {
  dbRun(
    db,
    "DELETE FROM deps_watch_marker WHERE item_id IN (SELECT id FROM item WHERE service = ?)",
    [service],
  );
}
