import { Database } from "bun:sqlite";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { tryLoadSqliteVec } from "../../index/sqlite-vec-load.ts";

export function freshDb(): Database {
  const db = new Database(":memory:");
  tryLoadSqliteVec(db);
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

export const NOW = Date.now();

/** Insert a minimal item row (no FTS — use freshDb + seed for FTS). */
export function insertItem(
  db: Database,
  id: string,
  service: string,
  title: string,
  modifiedAt = NOW,
  canonicalUrl: string | null = null,
): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, canonical_url)
     VALUES (?, ?, 'file', ?, ?, '', ?, ?, ?)`,
    [id, service, id, title, modifiedAt, modifiedAt, canonicalUrl],
  );
}
