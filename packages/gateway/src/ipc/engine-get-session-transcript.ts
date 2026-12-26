import type { Database } from "bun:sqlite";

import { readIndexedUserVersion } from "../index/migrations/schema-refusal.ts";
import { isOwnerReadKind } from "./_lib/owner-kinds.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { RpcMethodError } from "./server/rpc-error.ts";

/**
 * I63: a session's chat text is served only to the owner's read kinds (`cli`, `ui`, `editor`), checked
 * before the params and any read. Every other kind, an undeclared connection included, gets
 * `-32000 ERR_TRANSCRIPT_FORBIDDEN_CLIENT`. The kind is the connection's declaration, not proof.
 */
export function requireTranscriptReader(kind: ClientKind): void {
  if (isOwnerReadKind(kind)) return;
  throw new RpcMethodError(
    -32000,
    "ERR_TRANSCRIPT_FORBIDDEN_CLIENT: engine.getSessionTranscript is served only to the owner's own surfaces (the CLI, the desktop and the editor), on a connection that declared its kind",
  );
}

export type GetSessionTranscriptParams = {
  readonly sessionId: string;
  readonly limit?: number;
};

export type TranscriptTurn = {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestamp: number;
};

export type SessionTranscriptResult = {
  readonly sessionId: string;
  readonly turns: readonly TranscriptTurn[];
  readonly hasMore: boolean;
};

const MIN_LIMIT = 1;
const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 100;

function clampLimit(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_LIMIT;
  if (raw < MIN_LIMIT) return MIN_LIMIT;
  if (raw > MAX_LIMIT) return MAX_LIMIT;
  return Math.trunc(raw);
}

/** `session_memory` arrived in schema V10; an older index has no session to read. */
const SESSION_MEMORY_SCHEMA_VERSION = 10;

/**
 * A session's turns, read from `session_memory`: the store `runAsk` saves each question and answer
 * in (`persistConversationTurn`), the one the session list counts, and the one `session.clear`
 * empties, so a cleared session has no transcript left. The `tool` rows of a session are notes the
 * agent kept, not turns, and are left out before the limit is applied.
 *
 * With more turns than `limit`, the most recent `limit` are returned, oldest first, and `hasMore`
 * says older ones exist. `id` breaks a tie between turns saved in the same millisecond.
 */
function readSessionTranscript(db: Database, params: unknown): SessionTranscriptResult {
  if (typeof params !== "object" || params === null) {
    throw new RpcMethodError(-32602, "engine.getSessionTranscript requires params object");
  }
  const sid = (params as { sessionId?: unknown }).sessionId;
  if (typeof sid !== "string" || sid.length === 0) {
    throw new RpcMethodError(-32602, "engine.getSessionTranscript requires non-empty sessionId");
  }
  const limit = clampLimit((params as { limit?: unknown }).limit);
  if (readIndexedUserVersion(db) < SESSION_MEMORY_SCHEMA_VERSION) {
    return { sessionId: sid, turns: [], hasMore: false };
  }

  const stmt = db.prepare(
    `SELECT role, chunk_text AS text, created_at AS createdAt
     FROM session_memory
     WHERE session_id = ? AND role IN ('user', 'assistant')
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
  );
  type Row = { role: "user" | "assistant"; text: string; createdAt: number };
  // db.prepare() statements are not released by db.close() (#969).
  let rows: Row[];
  try {
    rows = stmt.all(sid, limit + 1) as Row[];
  } finally {
    stmt.finalize();
  }

  const hasMore = rows.length > limit;
  const turns = (hasMore ? rows.slice(0, limit) : rows)
    .reverse()
    .map((r): TranscriptTurn => ({ role: r.role, text: r.text, timestamp: r.createdAt }));
  return { sessionId: sid, turns, hasMore };
}

export function createGetSessionTranscriptHandler(
  db: Database,
): (params: unknown) => Promise<SessionTranscriptResult> {
  // The read is synchronous (bun:sqlite); `Promise.try` keeps the handler's Promise contract, so an
  // invalid-params `RpcMethodError` still arrives as a rejection.
  return (params) => Promise.try(() => readSessionTranscript(db, params));
}
