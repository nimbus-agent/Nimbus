import type { Database } from "bun:sqlite";

import { dbRun } from "./write.ts";

/**
 * Saved conversations (`session_memory`) keep their vectors in `vec_items_384`, beside those of the
 * item chunks. An entry whose vector is missing, or whose row number an item chunk also uses, has lost
 * it: `db repair` once deleted these vectors as orphans, and the numbers can be given out again.
 * Deleting such an entry would delete the item's vector through the `session_memory` trigger.
 */
const HAS_OWN_VECTOR = `
  s.vec_rowid IN (SELECT rowid FROM vec_items_384)
  AND NOT EXISTS (SELECT 1 FROM embedding_chunk c WHERE c.vec_rowid = s.vec_rowid AND c.dims = 384)`;

/** Negative: already detached by {@link detachLostSessionVectors}. NULL: a database without sqlite-vec. */
const LOST_VECTOR = `s.vec_rowid > 0 AND NOT (${HAS_OWN_VECTOR})`;

export function hasSessionMemory(db: Database): boolean {
  return (
    db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_memory'")
      .get() !== null
  );
}

function count(db: Database, where: string): number {
  const row = db.query(`SELECT COUNT(*) AS c FROM session_memory s WHERE ${where}`).get() as {
    c: number;
  } | null;
  return row?.c ?? 0;
}

/** `own`: entries with a vector of their own; `lost`: entries that point at none, or at an item's. */
export function countSessionVectors(db: Database): { own: number; lost: number } {
  if (!hasSessionMemory(db)) return { own: 0, lost: 0 };
  return { own: count(db, HAS_OWN_VECTOR), lost: count(db, LOST_VECTOR) };
}

/**
 * Points every entry without its own vector at a row number no vector ever has, so that deleting the
 * entry deletes no vector. Its text stays; it is not found by meaning any more. Returns how many.
 */
export function detachLostSessionVectors(db: Database): number {
  if (!hasSessionMemory(db)) return 0;
  return dbRun(
    db,
    `UPDATE session_memory SET vec_rowid = -id
     WHERE id IN (SELECT s.id FROM session_memory s WHERE ${LOST_VECTOR})`,
  ).changes;
}
