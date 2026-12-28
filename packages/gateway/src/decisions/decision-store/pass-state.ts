/** Where the pass is, and the wipe a rebuild starts from. */

import type { Database } from "bun:sqlite";
import { dbRun, dbTransaction } from "../../db/write.ts";

export interface PassState {
  /** `item_arrival.seq` up to which items were scanned. */
  readonly arrivalSeq: number;
  readonly lastPassAt: number | null;
  readonly lastPassNew: number;
  readonly scannedItems: number;
}

export function readPassState(db: Database): PassState {
  const r = db.query("SELECT * FROM decision_pass_state WHERE id = 1").get() as {
    arrival_seq: number;
    last_pass_at: number | null;
    last_pass_new: number;
    scanned_items: number;
  } | null;
  if (r === null) {
    return {
      arrivalSeq: 0,
      lastPassAt: null,
      lastPassNew: 0,
      scannedItems: 0,
    };
  }
  return {
    arrivalSeq: r.arrival_seq,
    lastPassAt: r.last_pass_at,
    lastPassNew: r.last_pass_new,
    scannedItems: r.scanned_items,
  };
}

export function writePassState(db: Database, s: PassState): void {
  dbRun(
    db,
    `INSERT INTO decision_pass_state
       (id, arrival_seq, last_pass_at, last_pass_new, scanned_items)
     VALUES (1, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       arrival_seq   = excluded.arrival_seq,
       last_pass_at  = excluded.last_pass_at,
       last_pass_new = excluded.last_pass_new,
       scanned_items = excluded.scanned_items`,
    [s.arrivalSeq, s.lastPassAt, s.lastPassNew, s.scannedItems],
  );
}

/**
 * Used only by `--rebuild`. Clears vetoes too — that is the point of a rebuild. Owner-accepted
 * `'agent'` rows (and their evidence) SURVIVE: they are not derivable from the index, so a
 * rebuild could never re-mine them; revoking the capture is how they leave. The place
 * is still reset so every historical item is re-scanned, and the per-type catch-up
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
