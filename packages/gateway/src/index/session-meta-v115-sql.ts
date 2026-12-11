/**
 * V115 - session titles and pins (Phase 8.5, Contextual Surfaces).
 *
 * A session exists only as a `session_id` on `session_memory` chunk rows (V10). This table holds the owner's
 * labels for a session: one row per titled or pinned session, deleted when it has neither. A pin keeps its
 * session out of `session.clear` with no id and out of the `[session] memory_ttl_hours` prune (owner ruling
 * 2026-12-06). No backfill.
 */
export const SESSION_META_V115_SQL = `CREATE TABLE IF NOT EXISTS session_meta (
  session_id  TEXT PRIMARY KEY,
  title       TEXT,
  pinned_at   INTEGER,
  updated_at  INTEGER NOT NULL
)`;

export const SESSION_META_V115_DESCRIPTION = "session titles and pins (Phase 8.5)";
