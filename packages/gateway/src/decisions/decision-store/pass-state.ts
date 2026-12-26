/** The pass watermark, and the wipe a rebuild starts from. */

import type { Database } from "bun:sqlite";
import { dbRun, dbTransaction } from "../../db/write.ts";

export interface PassState {
  readonly watermarkMs: number;
  readonly watermarkId: string;
  readonly lastPassAt: number | null;
  readonly lastPassNew: number;
  readonly scannedItems: number;
}

export function readPassState(db: Database): PassState {
  const r = db.query("SELECT * FROM decision_pass_state WHERE id = 1").get() as {
    watermark_ms: number;
    watermark_id: string;
    last_pass_at: number | null;
    last_pass_new: number;
    scanned_items: number;
  } | null;
  if (r === null) {
    return {
      watermarkMs: 0,
      watermarkId: "",
      lastPassAt: null,
      lastPassNew: 0,
      scannedItems: 0,
    };
  }
  return {
    watermarkMs: r.watermark_ms,
    watermarkId: r.watermark_id,
    lastPassAt: r.last_pass_at,
    lastPassNew: r.last_pass_new,
    scannedItems: r.scanned_items,
  };
}

export function writePassState(db: Database, s: PassState): void {
  dbRun(
    db,
    `INSERT INTO decision_pass_state
       (id, watermark_ms, watermark_id, last_pass_at, last_pass_new, scanned_items)
     VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       watermark_ms  = excluded.watermark_ms,
       watermark_id  = excluded.watermark_id,
       last_pass_at  = excluded.last_pass_at,
       last_pass_new = excluded.last_pass_new,
       scanned_items = excluded.scanned_items`,
    [s.watermarkMs, s.watermarkId, s.lastPassAt, s.lastPassNew, s.scannedItems],
  );
}

/**
 * Used only by `--rebuild`. Clears vetoes too — that is the point of a rebuild. Owner-accepted
 * `'agent'` rows (and their evidence) SURVIVE: they are not derivable from the index, so a
 * rebuild could never re-mine them; revoking the capture is how they leave. The pass-state
 * watermark is still reset so every historical item is re-scanned, and the per-type catch-up
 * cursors go with it, so every type starts again from the run-start reconcile rules rather than
 * from a cursor that described the store just cleared.
 */
export function clearDecisions(db: Database): void {
  dbTransaction(db, () => {
    dbRun(
      db,
      `DELETE FROM decision_evidence
        WHERE decision_id NOT IN (SELECT id FROM decision_record WHERE extraction_source = 'agent')`,
      [],
    );
    dbRun(db, "DELETE FROM decision_record WHERE extraction_source IS NOT 'agent'", []);
    dbRun(db, "DELETE FROM decision_pass_state", []);
    dbRun(db, "DELETE FROM source_catchup_state WHERE pass = 'decisions'", []);
  });
}
