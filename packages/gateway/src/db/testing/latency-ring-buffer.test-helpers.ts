import type { Database } from "bun:sqlite";

// Fixed epoch used so all clock-dependent branches are deterministic.
export const FIXED_NOW = 1_000_000_000;

export function fixedClock(): number {
  return FIXED_NOW;
}

// ─── Schema helpers ──────────────────────────────────────────────────────────

export function createLatencyTable(db: Database): void {
  db.exec(`
    CREATE TABLE query_latency_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      latency_ms INTEGER NOT NULL,
      query_type TEXT NOT NULL,
      recorded_at INTEGER NOT NULL
    )
  `);
}

// Fixed identifier mapping — no interpolated identifiers (DB-safety rule applies to tests too).
type CountableTable = "query_latency_log" | "slow_query_log";
const COUNT_SQL: Record<CountableTable, string> = {
  query_latency_log: "SELECT COUNT(*) AS c FROM query_latency_log",
  slow_query_log: "SELECT COUNT(*) AS c FROM slow_query_log",
};
export function countRows(db: Database, table: CountableTable): number {
  return (db.query(COUNT_SQL[table]).get() as { c: number }).c;
}
