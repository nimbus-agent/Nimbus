import type { SessionMemoryStore } from "../memory/session-memory-store.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import { isSessionLabelKind } from "./_lib/owner-kinds.ts";
import { asRecord } from "./connector-rpc-shared.ts";
import { requireTrimmedStringField } from "./rpc-params.ts";
import type { ClientKind } from "./server/client-kind.ts";

export class SessionRpcError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.rpcCode = rpcCode;
    this.name = "SessionRpcError";
  }
}

/** `rec[key]`, trimmed, or `Missing or invalid <key>` as a `SessionRpcError`. */
function requireString(rec: Record<string, unknown> | undefined, key: string): string {
  return requireTrimmedStringField(rec, key, SessionRpcError);
}

async function handleSessionAppend(params: unknown, store: SessionMemoryStore): Promise<unknown> {
  const rec = asRecord(params);
  const sessionId = requireString(rec, "sessionId");
  const chunkText = requireString(rec, "chunkText");
  const roleRaw = requireString(rec, "role");
  if (roleRaw !== "user" && roleRaw !== "assistant" && roleRaw !== "tool") {
    throw new SessionRpcError(-32602, "role must be user, assistant, or tool");
  }
  await store.append({
    sessionId,
    text: chunkText,
    role: roleRaw,
    createdAt: Date.now(),
  });
  return { ok: true };
}

async function handleSessionRecall(params: unknown, store: SessionMemoryStore): Promise<unknown> {
  const rec = asRecord(params);
  const sessionId = requireString(rec, "sessionId");
  const query = requireString(rec, "query");
  const topKRaw = rec?.["topK"];
  const topK =
    typeof topKRaw === "number" && Number.isFinite(topKRaw)
      ? Math.min(32, Math.max(1, Math.floor(topKRaw)))
      : 8;
  const chunks = await store.recall(sessionId, query, topK);
  return { chunks };
}

function handleSessionList(_p: unknown, store: SessionMemoryStore): unknown {
  return { sessions: store.listSessions() };
}

function handleSessionClear(params: unknown, store: SessionMemoryStore): unknown {
  const rec = asRecord(params);
  const sid =
    rec !== undefined && typeof rec["sessionId"] === "string" ? rec["sessionId"].trim() : "";
  if (sid === "") {
    // A pin protects its session from a clear with no id (owner ruling 2026-12-06).
    const { kept } = store.clearUnpinned();
    return { ok: true, cleared: "all", keptPinned: kept };
  }
  store.deleteSession(sid);
  return { ok: true, cleared: sid };
}

const TITLE_MAX = 200;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse control characters.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * The owner's labels on the owner's own sessions (Phase 8.5, I63's named carve-out `SESSION_LABEL_BY_KIND`): served
 * to `cli`, `ui` and `editor`, and refused to every other kind, and to an undeclared connection, before the params
 * are read. The kind is the connection's declaration, not proof.
 */
function requireOwnerKind(method: string, kind: ClientKind): void {
  if (!isSessionLabelKind(kind)) {
    throw new SessionRpcError(
      -32000,
      `ERR_SESSION_FORBIDDEN_CLIENT: ${method} is served only to the owner's own surfaces (the CLI, the desktop and the editor), on a connection that declared its kind`,
    );
  }
}

function requireOnlyKeys(
  method: string,
  rec: Record<string, unknown>,
  keys: readonly string[],
): void {
  for (const key of Object.keys(rec)) {
    if (!keys.includes(key)) {
      throw new SessionRpcError(-32602, `${method}: unknown parameter "${key}"`);
    }
  }
}

function notFound(sessionId: string): SessionRpcError {
  return new SessionRpcError(-32602, `ERR_SESSION_NOT_FOUND: no session ${sessionId} is stored`);
}

function parseTitle(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== "string") {
    throw new SessionRpcError(-32602, "session.setTitle: title must be a string or null");
  }
  const title = raw.trim();
  if (title === "" || title.length > TITLE_MAX || CONTROL_CHARS.test(title)) {
    throw new SessionRpcError(
      -32602,
      `session.setTitle: title must be 1 to ${String(TITLE_MAX)} characters with no control characters, or null to clear it`,
    );
  }
  return title;
}

function handleSetTitle(params: unknown, store: SessionMemoryStore, kind: ClientKind): unknown {
  requireOwnerKind("session.setTitle", kind);
  const rec = asRecord(params) ?? {};
  requireOnlyKeys("session.setTitle", rec, ["sessionId", "title"]);
  const sessionId = requireString(rec, "sessionId");
  if (!Object.hasOwn(rec, "title")) {
    throw new SessionRpcError(-32602, "session.setTitle: title is required (null clears it)");
  }
  const title = parseTitle(rec["title"]);
  if (!store.setTitle(sessionId, title, Date.now()).found) throw notFound(sessionId);
  return { ok: true, sessionId, title };
}

function handleSetPinned(params: unknown, store: SessionMemoryStore, kind: ClientKind): unknown {
  requireOwnerKind("session.setPinned", kind);
  const rec = asRecord(params) ?? {};
  requireOnlyKeys("session.setPinned", rec, ["sessionId", "pinned"]);
  const sessionId = requireString(rec, "sessionId");
  const pinned = rec["pinned"];
  if (typeof pinned !== "boolean") {
    throw new SessionRpcError(-32602, "session.setPinned: pinned must be a boolean");
  }
  const out = store.setPinned(sessionId, pinned, Date.now());
  if (!out.found) throw notFound(sessionId);
  return { ok: true, sessionId, pinned, pinnedAt: out.pinnedAt };
}

export async function dispatchSessionRpc(options: {
  method: string;
  params: unknown;
  store: SessionMemoryStore;
  /** The connection's declared kind; absent means undeclared, which the owner-only methods refuse. */
  kind?: ClientKind;
}): Promise<RpcMissOrHit> {
  const kind = options.kind ?? "unknown";
  return dispatchByMethod<SessionMemoryStore>(options.method, options.params, options.store, {
    "session.append": handleSessionAppend,
    "session.recall": handleSessionRecall,
    "session.list": handleSessionList,
    "session.clear": handleSessionClear,
    "session.setTitle": (p, store) => handleSetTitle(p, store, kind),
    "session.setPinned": (p, store) => handleSetPinned(p, store, kind),
  });
}
