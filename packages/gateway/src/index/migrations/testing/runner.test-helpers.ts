import { Database } from "bun:sqlite";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function freshDb(): Database {
  return new Database(":memory:");
}

/** Get all table names in a database */
export function tableNames(db: Database): string[] {
  return (
    db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
  ).map((r) => r["name"]);
}

/** Count rows in _schema_migrations */
export function migrationCount(db: Database): number {
  const row = db.query("SELECT COUNT(*) AS c FROM _schema_migrations").get() as
    | { c: number }
    | undefined;
  return row?.["c"] ?? 0;
}

/** Read the current user_version */
export function userVersion(db: Database): number {
  const row = db.query("PRAGMA user_version").get() as { user_version: number } | undefined;
  return row?.["user_version"] ?? 0;
}
