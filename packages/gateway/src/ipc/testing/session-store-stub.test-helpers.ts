import type {
  SessionChunk,
  SessionListEntry,
  SessionMemoryRecallHit,
  SessionMemoryStore,
} from "../../memory/session-memory-store.ts";

/** A recording stand-in for `SessionMemoryStore`, shared by the `session.*` RPC tests. */
type AppendCall = SessionChunk;
type RecallCall = { sessionId: string; query: string; topK: number };

export type StubStore = {
  store: SessionMemoryStore;
  appendCalls: AppendCall[];
  recallCalls: RecallCall[];
  deleted: string[];
  listed: number;
  setSessions: (
    rows: Array<{ sessionId: string; lastWriteAt: number; chunkCount: number }>,
  ) => void;
  setRecallResult: (hits: SessionMemoryRecallHit[]) => void;
  titleCalls: Array<{ sessionId: string; title: string | null }>;
  pinCalls: Array<{ sessionId: string; pinned: boolean }>;
  clearUnpinnedCalls: number;
  setFound: (found: boolean) => void;
};

export function makeStubStore(): StubStore {
  const appendCalls: AppendCall[] = [];
  const recallCalls: RecallCall[] = [];
  const deleted: string[] = [];
  let listed = 0;
  let sessions: Array<{ sessionId: string; lastWriteAt: number; chunkCount: number }> = [];
  let recallHits: SessionMemoryRecallHit[] = [];
  const titleCalls: Array<{ sessionId: string; title: string | null }> = [];
  const pinCalls: Array<{ sessionId: string; pinned: boolean }> = [];
  let clearUnpinnedCalls = 0;
  let found = true;
  const stub = {
    setTitle(sessionId: string, title: string | null): { found: boolean } {
      titleCalls.push({ sessionId, title });
      return { found };
    },
    setPinned(sessionId: string, pinned: boolean): { found: boolean; pinnedAt: number | null } {
      pinCalls.push({ sessionId, pinned });
      return { found, pinnedAt: found && pinned ? 1234 : null };
    },
    clearUnpinned(): { kept: number } {
      clearUnpinnedCalls += 1;
      return { kept: 2 };
    },
    append(chunk: SessionChunk): Promise<void> {
      appendCalls.push(chunk);
      return Promise.resolve();
    },
    recall(sessionId: string, query: string, topK = 8): Promise<SessionMemoryRecallHit[]> {
      recallCalls.push({ sessionId, query, topK });
      return Promise.resolve(recallHits);
    },
    deleteSession(sessionId: string): void {
      deleted.push(sessionId);
    },
    listSessions(): SessionListEntry[] {
      listed += 1;
      return sessions.map((r) => ({ title: null, pinned: false, pinnedAt: null, ...r }));
    },
  };
  return {
    store: stub as unknown as SessionMemoryStore,
    appendCalls,
    recallCalls,
    deleted,
    get listed() {
      return listed;
    },
    titleCalls,
    pinCalls,
    get clearUnpinnedCalls() {
      return clearUnpinnedCalls;
    },
    setFound(v: boolean): void {
      found = v;
    },
    setSessions(rows): void {
      sessions = rows;
    },
    setRecallResult(hits): void {
      recallHits = hits;
    },
  } as StubStore;
}
