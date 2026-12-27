import type { Database } from "bun:sqlite";

import { dbRun, dbTransaction } from "../db/write.ts";
import { JOINED_LATER_TYPES, sourceTypesFor } from "./source-kinds.ts";
import { sourceFilterSql } from "./source-mapping.ts";

/**
 * Catch-up for source types that joined a pass's mapping (decisions or glossary) after the main cursor passed their
 * items (schema V74 `source_catchup_state`, spec § 6).
 *
 * Each pass keeps ONE cursor, an `item_arrival.seq` (e.g. in `decision_pass_state`). A type mapped later
 * sits behind it forever, and a type unmapped for a while misses everything that arrived meanwhile. Each type
 * therefore carries its own cursor here, scanned from where it stopped up to the main cursor the
 * run started at. Catch-up writes ONLY this table: writing an older cursor into
 * `decision_pass_state` would rewind the main cursor and re-scan the whole index.
 */

export type CatchupPass = "decisions" | "glossary";

export type CatchupType = { readonly serviceType: string; readonly arrivalSeq: number };

function writeRow(
  db: Database,
  pass: CatchupPass,
  serviceType: string,
  arrivalSeq: number,
  done: boolean,
): void {
  dbRun(
    db,
    `INSERT INTO source_catchup_state (pass, service_type, arrival_seq, done)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(pass, service_type) DO UPDATE SET
       arrival_seq = excluded.arrival_seq,
       done        = excluded.done`,
    [pass, serviceType, arrivalSeq, done ? 1 : 0],
  );
}

/** Whether the main cursor has already passed a row of this `service:type`. */
function hasItemBehind(db: Database, serviceType: string, mainCursor: number): boolean {
  const at = serviceType.indexOf(":");
  const row = db
    .query("SELECT 1 FROM item_arrival WHERE service = ? AND type = ? AND seq <= ? LIMIT 1")
    .get(serviceType.slice(0, at), serviceType.slice(at + 1), mainCursor);
  return row !== null;
}

/**
 * Run-start bookkeeping, in its own transaction, before catch-up and the delta scan.
 *
 * - An effective type with no row: a built-in one is already covered by the main cursor, so it
 *   starts `done` there; any other starts not-done from the first item, and so does a built-in one
 *   that joined later (`JOINED_LATER_TYPES`) when rows of it are behind. With none behind it is
 *   covered: whatever arrives later is ahead of the main cursor, a new connector's old items too.
 * - A built-in type that is NOT effective and has no row (an owner excluded it before the first
 *   run after V74) is parked not-done at the main cursor: everything up to here was mined while
 *   no mapping existed, and only what arrives while it stays excluded must be caught up.
 * - A `done` row whose type left the set re-opens at the main cursor of this moment, so a later
 *   re-add scans only the window it was unmapped for.
 * - A not-done row whose type left the set is left alone; its cursor is still correct.
 */
export function reconcileCatchupRows(
  db: Database,
  pass: CatchupPass,
  effective: readonly string[],
  builtin: ReadonlySet<string>,
  mainCursor: number,
): void {
  dbTransaction(db, () => {
    const rows = db
      .query("SELECT service_type, done FROM source_catchup_state WHERE pass = ?")
      .all(pass) as { service_type: string; done: number }[];
    const known = new Map(rows.map((r) => [r.service_type, r.done === 1]));
    const eff = new Set(effective);
    for (const serviceType of new Set([...effective, ...builtin])) {
      if (known.has(serviceType)) continue;
      const behind =
        JOINED_LATER_TYPES.has(serviceType) && hasItemBehind(db, serviceType, mainCursor);
      const covered = builtin.has(serviceType) && !behind;
      writeRow(db, pass, serviceType, covered ? mainCursor : 0, covered && eff.has(serviceType));
    }
    for (const [serviceType, done] of known) {
      if (done && !eff.has(serviceType)) writeRow(db, pass, serviceType, mainCursor, false);
    }
  });
}

/** The effective types still to catch up, with their cursors, in a stable order. */
export function catchupTypes(
  db: Database,
  pass: CatchupPass,
  effective: readonly string[],
): readonly CatchupType[] {
  const eff = new Set(effective);
  const rows = db
    .query(
      `SELECT service_type, arrival_seq FROM source_catchup_state
        WHERE pass = ? AND done = 0
        ORDER BY service_type ASC`,
    )
    .all(pass) as { service_type: string; arrival_seq: number }[];
  return rows
    .filter((r) => eff.has(r.service_type))
    .map((r) => ({ serviceType: r.service_type, arrivalSeq: r.arrival_seq }));
}

export interface CatchupRun<R extends { seq: number }> {
  readonly pass: CatchupPass;
  readonly batchLimit: number;
  /** Batches this run may spend; shared with the delta scan, which gets what is left. */
  readonly maxBatches: number;
  /** Re-checked before every batch, so a type that leaves the mapping mid-run stops. */
  readonly isEffective: (serviceType: string) => boolean;
  /** Rows of ONE type strictly after `after`, up to and including the run-start main cursor. */
  readonly scan: (serviceType: string, after: number, limit: number) => R[];
  /** Mines the rows; called inside the transaction that advances the type's cursor. */
  readonly mine: (rows: readonly R[]) => number;
}

export interface CatchupSummary {
  readonly batches: number;
  readonly scanned: number;
  readonly discovered: number;
  /** `false` when the batch budget ran out with a type still behind the main cursor. */
  readonly complete: boolean;
}

/**
 * Drains each type in bounded batches. Every batch commits its mined rows and the type's advanced
 * cursor together; a batch shorter than the limit (an empty one included) reaches the upper bound,
 * so the type is marked `done` in that same transaction.
 */
export function runCatchup<R extends { seq: number }>(
  db: Database,
  types: readonly CatchupType[],
  run: CatchupRun<R>,
): CatchupSummary {
  let batches = 0;
  let scanned = 0;
  let discovered = 0;
  for (const t of types) {
    let cursor = t.arrivalSeq;
    while (run.isEffective(t.serviceType)) {
      if (batches >= run.maxBatches) return { batches, scanned, discovered, complete: false };
      batches++;
      const rows = run.scan(t.serviceType, cursor, run.batchLimit);
      const next = rows.at(-1)?.seq ?? cursor;
      const done = rows.length < run.batchLimit;
      dbTransaction(db, () => {
        discovered += run.mine(rows);
        writeRow(db, run.pass, t.serviceType, next, done);
      });
      scanned += rows.length;
      cursor = next;
      if (done) break;
    }
  }
  return { batches, scanned, discovered, complete: true };
}

/**
 * Every type this pass has ever tracked: the built-ins in table order, then each other
 * `service_type` with a `source_catchup_state` row for THIS pass, in `service_type` order.
 */
export function knownSourceTypes(db: Database, pass: CatchupPass): readonly string[] {
  const builtin = sourceTypesFor(pass);
  const have = new Set(builtin);
  const rows = db
    .query("SELECT service_type FROM source_catchup_state WHERE pass = ? ORDER BY service_type ASC")
    .all(pass) as { service_type: string }[];
  const extra = rows.map((r) => r.service_type).filter((t) => !have.has(t));
  return Object.freeze([...builtin, ...extra]);
}

/** Columns both passes' scan rows carry. */
export const SCAN_COLUMNS =
  "a.seq, i.id, i.service, i.type, i.title, i.body, i.body_complete, i.modified_at";

/** One row of `SCAN_COLUMNS`. */
export type ScanRow = {
  seq: number;
  id: string;
  service: string;
  type: string;
  title: string;
  body: string | null;
  body_complete: number;
  modified_at: number;
};

// CROSS JOIN fixes the order in both scans: from what arrived to the items.

/**
 * One catch-up batch: ONE type, after its own cursor, up to and including the main cursor the run
 * started at. `service`/`type` are matched as two equality columns, never the concatenation, so
 * `idx_item_arrival_service_type (service, type, seq)` serves the range and the ORDER BY. Exported for
 * the query-plan test that pins this.
 */
export const CATCHUP_SCAN_SQL = `SELECT ${SCAN_COLUMNS}
         FROM item_arrival a CROSS JOIN item i ON i.id = a.item_id
        WHERE a.service = ? AND a.type = ?
          AND a.seq > ? AND a.seq <= ?
        ORDER BY a.seq ASC
        LIMIT ?`;

export function scanCatchup(
  db: Database,
  serviceType: string,
  after: number,
  upTo: number,
  limit: number,
): ScanRow[] {
  const at = serviceType.indexOf(":");
  return db
    .query(CATCHUP_SCAN_SQL)
    .all(serviceType.slice(0, at), serviceType.slice(at + 1), after, upTo, limit) as ScanRow[];
}

/** What arrived after `after`, up to and including `upTo`, of the given types. */
export function scanArrivals(
  db: Database,
  types: readonly string[],
  after: number,
  upTo: number,
  limit: number,
): ScanRow[] {
  const { sql, params } = sourceFilterSql(types, "a");
  return db
    .query(
      `SELECT ${SCAN_COLUMNS}
         FROM item_arrival a CROSS JOIN item i ON i.id = a.item_id
        WHERE a.seq > ? AND a.seq <= ? AND ${sql}
        ORDER BY a.seq ASC
        LIMIT ?`,
    )
    .all(after, upTo, ...params, limit) as ScanRow[];
}

/**
 * Where a scan leaves the main cursor. A batch shorter than its limit has seen everything up to
 * `upTo`, also when nothing matched: items of other types are then not walked again.
 */
export function cursorAfter(rows: readonly ScanRow[], upTo: number, limit: number): number {
  return rows.length < limit ? upTo : (rows.at(-1)?.seq ?? upTo);
}
