import { Database } from "bun:sqlite";

// ---------------------------------------------------------------------------
// Minimal schema helpers
// ---------------------------------------------------------------------------

/**
 * Creates the minimal set of tables needed by verifyIndex (called from
 * repairIndex) and by the repair functions themselves, WITHOUT loading
 * sqlite-vec. vec_items_384 is created as a plain table so COUNT/DELETE work.
 */
export function buildMinimalDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    -- Required by checkIntegrity (always first check in verifyIndex)
    -- Nothing special needed — PRAGMA integrity_check works on any db.

    -- _schema_migrations — required by checkSchemaVersion
    CREATE TABLE IF NOT EXISTS _schema_migrations (
      version     INTEGER PRIMARY KEY,
      description TEXT NOT NULL,
      applied_at  INTEGER NOT NULL
    );

    -- sync_state — required by checkOrphanedSyncTokens + repairOrphanedSyncTokens
    CREATE TABLE IF NOT EXISTS sync_state (
      connector_id    TEXT PRIMARY KEY,
      last_sync_at    INTEGER,
      next_sync_token TEXT
    );

    -- scheduler_state — required by checkOrphanedSyncTokens + repairVecOrphans cursor reset
    CREATE TABLE IF NOT EXISTS scheduler_state (
      service_id              TEXT PRIMARY KEY,
      cursor                  TEXT,
      interval_ms             INTEGER NOT NULL DEFAULT 60000,
      last_sync_at            INTEGER,
      next_sync_at            INTEGER,
      status                  TEXT    NOT NULL DEFAULT 'ok',
      error_msg               TEXT,
      consecutive_failures    INTEGER NOT NULL DEFAULT 0,
      paused                  INTEGER NOT NULL DEFAULT 0
    );

    -- audit_log — written by writeAuditEntry after repairs
    CREATE TABLE IF NOT EXISTS audit_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      action_type TEXT NOT NULL,
      hitl_status TEXT NOT NULL,
      action_json TEXT NOT NULL,
      timestamp   INTEGER NOT NULL,
      row_hash    TEXT,
      prev_hash   TEXT,
      session_id  TEXT
    );

    -- item_fts as a NON-fts5 table so the integrity-check INSERT throws
    -- (used by the fts5_consistency fail path; recreated per-test as needed)

    -- item: repairVecOrphans clears only the chunks of items that exist
    CREATE TABLE IF NOT EXISTS item (id TEXT PRIMARY KEY);

    -- vec_items_384 as a PLAIN table (no sqlite-vec extension required)
    CREATE TABLE IF NOT EXISTS vec_items_384 (
      rowid INTEGER PRIMARY KEY
    );

    -- embedding_chunk — required by checkVecRowidAlignment
    CREATE TABLE IF NOT EXISTS embedding_chunk (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id     TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      chunk_text  TEXT NOT NULL,
      vec_rowid   INTEGER,
      model       TEXT,
      dims        INTEGER,
      embedded_at INTEGER
    );
  `);
  return db;
}

/**
 * Stamp the _schema_migrations table so checkSchemaVersion is satisfied
 * at the given version number.
 */
export function stampVersion(db: Database, version: number): void {
  db.run(
    `INSERT OR REPLACE INTO _schema_migrations (version, description, applied_at) VALUES (?, 'test', 1)`,
    [version],
  );
  db.exec(`PRAGMA user_version = ${String(version)}`);
}
