import type { Database } from "bun:sqlite";

import { dbRun, dbTransaction } from "../db/write.ts";
import { readIndexedUserVersion } from "../index/migrations/schema-refusal.ts";

/**
 * Session titles and pins (Phase 8.5, schema V115). `session_meta` holds the owner's labels for a session
 * that otherwise exists only as a `session_id` on `session_memory` chunks. A row exists only while the
 * session has a title or a pin. A pin keeps the session out of a no-id clear and out of the TTL prune
 * (owner ruling 2026-12-06).
 */

export type SessionListEntry = {
  sessionId: string;
  lastWriteAt: number;
  chunkCount: number;
  title: string | null;
  pinned: boolean;
  pinnedAt: number | null;
};

/** The chunk ids of every pinned session, for the prune and the clear to exclude. */
export const PINNED_SESSION_IDS_SQL =
  "SELECT session_id FROM session_meta WHERE pinned_at IS NOT NULL";

export function hasSessionMeta(db: Database): boolean {
  return readIndexedUserVersion(db) >= 115;
}

export function listSessionsWithMeta(db: Database): SessionListEntry[] {
  const rows = db
    .query(
      `SELECT s.sessionId AS sessionId, s.lastWriteAt AS lastWriteAt, s.chunkCount AS chunkCount,
              m.title AS title, m.pinned_at AS pinnedAt
       FROM (
         SELECT session_id AS sessionId, MAX(created_at) AS lastWriteAt, COUNT(*) AS chunkCount
         FROM session_memory
         GROUP BY session_id
       ) s
       LEFT JOIN session_meta m ON m.session_id = s.sessionId
       ORDER BY (m.pinned_at IS NULL), m.pinned_at DESC, s.lastWriteAt DESC
       LIMIT 500`,
    )
    .all() as Array<{
    sessionId: string;
    lastWriteAt: number;
    chunkCount: number;
    title: string | null;
    pinnedAt: number | null;
  }>;
  return rows.map((r) => ({
    sessionId: r.sessionId,
    lastWriteAt: r.lastWriteAt,
    chunkCount: r.chunkCount,
    title: r.title,
    pinned: r.pinnedAt !== null,
    pinnedAt: r.pinnedAt,
  }));
}

function sessionExists(db: Database, sessionId: string): boolean {
  return (
    db.query("SELECT 1 AS one FROM session_memory WHERE session_id = ? LIMIT 1").get(sessionId) !==
    null
  );
}

/** Deletes the label row when it carries neither a title nor a pin. */
function dropEmptyMeta(db: Database, sessionId: string): void {
  dbRun(
    db,
    "DELETE FROM session_meta WHERE session_id = ? AND title IS NULL AND pinned_at IS NULL",
    [sessionId],
  );
}

export function setSessionTitle(
  db: Database,
  sessionId: string,
  title: string | null,
  nowMs: number,
): { found: boolean } {
  if (!sessionExists(db, sessionId)) return { found: false };
  dbTransaction(db, () => {
    dbRun(
      db,
      `INSERT INTO session_meta (session_id, title, pinned_at, updated_at) VALUES (?, ?, NULL, ?)
       ON CONFLICT(session_id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at`,
      [sessionId, title, nowMs],
    );
    dropEmptyMeta(db, sessionId);
  });
  return { found: true };
}

export function setSessionPinned(
  db: Database,
  sessionId: string,
  pinned: boolean,
  nowMs: number,
): { found: boolean; pinnedAt: number | null } {
  if (!sessionExists(db, sessionId)) return { found: false, pinnedAt: null };
  dbTransaction(db, () => {
    // Re-pinning keeps the original pinnedAt, so a pinned session keeps its place in the list.
    dbRun(
      db,
      `INSERT INTO session_meta (session_id, title, pinned_at, updated_at) VALUES (?, NULL, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         pinned_at = CASE WHEN excluded.pinned_at IS NULL THEN NULL
                          ELSE COALESCE(session_meta.pinned_at, excluded.pinned_at) END,
         updated_at = excluded.updated_at`,
      [sessionId, pinned ? nowMs : null, nowMs],
    );
    dropEmptyMeta(db, sessionId);
  });
  const row = db
    .query("SELECT pinned_at AS pinnedAt FROM session_meta WHERE session_id = ?")
    .get(sessionId) as { pinnedAt: number | null } | null;
  return { found: true, pinnedAt: row?.pinnedAt ?? null };
}

export function deleteSessionMeta(db: Database, sessionId: string): void {
  dbRun(db, "DELETE FROM session_meta WHERE session_id = ?", [sessionId]);
}

/** Labels of unpinned sessions with no chunks left (after a prune or a clear). */
export function deleteOrphanedSessionMeta(db: Database): void {
  dbRun(
    db,
    `DELETE FROM session_meta
     WHERE pinned_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM session_memory sm WHERE sm.session_id = session_meta.session_id)`,
  );
}
