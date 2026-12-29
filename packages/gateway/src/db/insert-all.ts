import type { Database, SQLQueryBindings } from "bun:sqlite";
import { dbStmtRun, escapeIdentifier } from "./write.ts";

/** Inserts every row through one prepared statement, which is finalized whatever happens. */
export function insertAll(
  db: Database,
  table: string,
  columns: readonly string[],
  rows: readonly (readonly SQLQueryBindings[])[],
): void {
  const marks = columns.map(() => "?").join(", ");
  const statement = db.prepare(
    `INSERT INTO ${escapeIdentifier(table)} (${columns.map(escapeIdentifier).join(", ")}) VALUES (${marks})`,
  );
  try {
    for (const row of rows) dbStmtRun(statement, ...row);
  } finally {
    statement.finalize();
  }
}
