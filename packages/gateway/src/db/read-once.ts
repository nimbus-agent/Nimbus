import type { Database, SQLQueryBindings } from "bun:sqlite";

/**
 * One read whose statement is finalized. Not `db.query`: a statement in bun's cache can stay active after a
 * window or CTE read, or after a migration, and then the file cannot be closed (Windows: EBUSY on delete).
 */
export function readOnce<T>(db: Database, sql: string, ...params: SQLQueryBindings[]): T[] {
  const stmt = db.prepare(sql);
  try {
    return stmt.all(...params) as T[];
  } finally {
    stmt.finalize();
  }
}
