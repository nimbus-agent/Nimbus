import type { Database } from "bun:sqlite";

/** The number of the item that arrived last; 0 for an empty index. */
export function highestArrival(db: Database): number {
  const row = db.query("SELECT MAX(seq) AS seq FROM item_arrival").get() as { seq: number | null };
  return row.seq ?? 0;
}
