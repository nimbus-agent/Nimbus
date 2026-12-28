/**
 * The one writer of `connector_call_budget` (V125): one row per service, about one UTC day. A row
 * of an earlier day counts as empty, except `small_account`, which outlives the day.
 */

import type { Database } from "bun:sqlite";
import { dbRun, dbTransaction } from "../db/write.ts";

export type CallBudgetState = {
  readonly calls: number;
  /** The account's daily call limit as the service reported it today; `null`: not known. */
  readonly total: number | null;
  /** The calls the whole account had used when the limit was last read. */
  readonly consumption: number | null;
  /** `calls` at that moment: the ones made since are not in `consumption`. */
  readonly callsAtRead: number | null;
  /** When the limit was last asked for today, whether or not it was told. */
  readonly readAt: number | null;
  /** The account's limit was reached while its size was unknown. */
  readonly smallAccount: boolean;
};

export type AccountUsage = {
  readonly total: number | null;
  readonly consumption: number | null;
  readonly readAt: number;
};

type Row = {
  day: string;
  calls: number;
  total: number | null;
  consumption: number | null;
  calls_at_read: number | null;
  read_at: number | null;
  small_account: number;
};

export function readCallBudget(db: Database, service: string, day: string): CallBudgetState {
  const row = db
    .query(
      `SELECT day, calls, total, consumption, calls_at_read, read_at, small_account
         FROM connector_call_budget WHERE service = ?`,
    )
    .get(service) as Row | null;
  const today = row !== null && row.day === day ? row : null;
  return {
    calls: today?.calls ?? 0,
    total: today?.total ?? null,
    consumption: today?.consumption ?? null,
    callsAtRead: today?.calls_at_read ?? null,
    readAt: today?.read_at ?? null,
    smallAccount: row?.small_account === 1,
  };
}

/**
 * Makes the row `day`'s, adding `calls` to that day's count. Every `CASE` reads the stored day,
 * whatever the order: SQLite evaluates the right-hand sides before it assigns any column.
 */
function touch(db: Database, service: string, day: string, calls: number): void {
  dbRun(
    db,
    `INSERT INTO connector_call_budget (service, day, calls) VALUES (?, ?, ?)
     ON CONFLICT (service) DO UPDATE SET
       calls = CASE WHEN day = excluded.day THEN calls ELSE 0 END + excluded.calls,
       total = CASE WHEN day = excluded.day THEN total END,
       consumption = CASE WHEN day = excluded.day THEN consumption END,
       calls_at_read = CASE WHEN day = excluded.day THEN calls_at_read END,
       read_at = CASE WHEN day = excluded.day THEN read_at END,
       day = excluded.day`,
    [service, day, calls],
  );
}

export function countCall(db: Database, service: string, day: string): void {
  touch(db, service, day, 1);
}

export function recordAccountUsage(
  db: Database,
  service: string,
  day: string,
  usage: AccountUsage,
): void {
  dbTransaction(db, () => {
    touch(db, service, day, 0);
    dbRun(
      db,
      `UPDATE connector_call_budget
          SET total = ?, consumption = ?, calls_at_read = calls, read_at = ?,
              small_account = CASE WHEN ? IS NULL THEN small_account ELSE 0 END
        WHERE service = ?`,
      [usage.total, usage.consumption, usage.readAt, usage.total, service],
    );
  });
}

export function markSmallAccount(db: Database, service: string, day: string): void {
  dbTransaction(db, () => {
    touch(db, service, day, 0);
    dbRun(db, "UPDATE connector_call_budget SET small_account = 1 WHERE service = ?", [service]);
  });
}

export function deleteCallBudget(db: Database, service: string): void {
  dbRun(db, "DELETE FROM connector_call_budget WHERE service = ?", [service]);
}
