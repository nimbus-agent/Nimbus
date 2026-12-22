/** The pass watermark, and the wipe a rebuild starts from. */

import type { Database } from "bun:sqlite";
import { dbRun } from "../../db/write.ts";

export type GlossaryPassState = {
  watermarkMs: number;
  /** Tiebreaker within `watermarkMs` — the `item.id` of the last scanned row. */
  watermarkId: string;
  lastPassAt: number | null;
  lastPassNew: number;
  scannedItems: number;
};

export function readPassState(db: Database): GlossaryPassState {
  const r = db.query("SELECT * FROM glossary_pass_state WHERE id = 1").get() as {
    watermark_ms: number;
    watermark_id: string;
    last_pass_at: number | null;
    last_pass_new: number;
    scanned_items: number;
  } | null;
  if (r === null) {
    return { watermarkMs: 0, watermarkId: "", lastPassAt: null, lastPassNew: 0, scannedItems: 0 };
  }
  return {
    watermarkMs: r.watermark_ms,
    watermarkId: r.watermark_id,
    lastPassAt: r.last_pass_at,
    lastPassNew: r.last_pass_new,
    scannedItems: r.scanned_items,
  };
}

export function writePassState(db: Database, s: GlossaryPassState): void {
  dbRun(
    db,
    `INSERT INTO glossary_pass_state
       (id, watermark_ms, watermark_id, last_pass_at, last_pass_new, scanned_items)
     VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       watermark_ms = excluded.watermark_ms, watermark_id = excluded.watermark_id,
       last_pass_at = excluded.last_pass_at,
       last_pass_new = excluded.last_pass_new, scanned_items = excluded.scanned_items`,
    [s.watermarkMs, s.watermarkId, s.lastPassAt, s.lastPassNew, s.scannedItems],
  );
}

/**
 * `--rebuild` truncation. Owner-accepted `'agent'` rows SURVIVE: they cannot be re-derived from the
 * index (the accepted capture is their only source), so deleting them would silently undo an
 * acceptance. The pass watermark is still reset, so mined terms are re-discovered.
 */
export function clearGlossary(db: Database): void {
  dbRun(db, "DELETE FROM glossary_term WHERE definition_source IS NOT 'agent'", []);
  dbRun(db, "DELETE FROM glossary_pass_state", []);
  // The per-type catch-up cursors are part of the pass state: left behind, a rebuilt glossary
  // would treat every mapped type as already caught up.
  dbRun(db, "DELETE FROM source_catchup_state WHERE pass = 'glossary'", []);
}
