import { describe, expect, test } from "bun:test";
import type {
  SessionChunk,
  SessionListEntry,
  SessionMemoryRecallHit,
  SessionMemoryStore,
} from "../memory/session-memory-store.ts";
import { dispatchSessionRpc, SessionRpcError } from "./session-rpc.ts";

type AppendCall = SessionChunk;
type RecallCall = { sessionId: string; query: string; topK: number };

type StubStore = {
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

function makeStubStore(): StubStore {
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
    async append(chunk: SessionChunk): Promise<void> {
      appendCalls.push(chunk);
    },
    async recall(sessionId: string, query: string, topK = 8): Promise<SessionMemoryRecallHit[]> {
      recallCalls.push({ sessionId, query, topK });
      return recallHits;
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

describe("SessionRpcError", () => {
  test("carries rpcCode + name + message", () => {
    const err = new SessionRpcError(-32602, "boom");
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("SessionRpcError");
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).toBe("boom");
  });
});

describe("dispatchSessionRpc — unknown method", () => {
  test("returns kind:miss for any method outside session.*", async () => {
    const stub = makeStubStore();
    const result = await dispatchSessionRpc({
      method: "engine.ask",
      params: {},
      store: stub.store,
    });
    expect(result).toEqual({ kind: "miss" });
  });

  test("returns kind:miss for unknown session.* method", async () => {
    const stub = makeStubStore();
    const result = await dispatchSessionRpc({
      method: "session.unknown",
      params: {},
      store: stub.store,
    });
    expect(result).toEqual({ kind: "miss" });
  });
});

describe("session.append", () => {
  test("happy path: records chunk with createdAt~now", async () => {
    const stub = makeStubStore();
    const before = Date.now();
    const result = await dispatchSessionRpc({
      method: "session.append",
      params: { sessionId: "sess-1", chunkText: "hello", role: "user" },
      store: stub.store,
    });
    const after = Date.now();
    expect(result).toEqual({ kind: "hit", value: { ok: true } });
    expect(stub.appendCalls).toHaveLength(1);
    expect(stub.appendCalls[0]?.sessionId).toBe("sess-1");
    expect(stub.appendCalls[0]?.text).toBe("hello");
    expect(stub.appendCalls[0]?.role).toBe("user");
    expect(stub.appendCalls[0]?.createdAt).toBeGreaterThanOrEqual(before);
    expect(stub.appendCalls[0]?.createdAt).toBeLessThanOrEqual(after);
  });

  test("trims whitespace from sessionId, chunkText, and role", async () => {
    const stub = makeStubStore();
    await dispatchSessionRpc({
      method: "session.append",
      params: { sessionId: "  sess-1  ", chunkText: "  text  ", role: "  user  " },
      store: stub.store,
    });
    expect(stub.appendCalls[0]?.sessionId).toBe("sess-1");
    expect(stub.appendCalls[0]?.text).toBe("text");
    expect(stub.appendCalls[0]?.role).toBe("user");
  });

  test("accepts roles user / assistant / tool", async () => {
    const stub = makeStubStore();
    for (const role of ["user", "assistant", "tool"] as const) {
      await dispatchSessionRpc({
        method: "session.append",
        params: { sessionId: "s", chunkText: "t", role },
        store: stub.store,
      });
    }
    expect(stub.appendCalls.map((c) => c.role)).toEqual(["user", "assistant", "tool"]);
  });

  test("missing sessionId throws -32602", async () => {
    const stub = makeStubStore();
    await expect(
      dispatchSessionRpc({
        method: "session.append",
        params: { chunkText: "x", role: "user" },
        store: stub.store,
      }),
    ).rejects.toThrow(SessionRpcError);
  });

  test("missing chunkText throws -32602", async () => {
    const stub = makeStubStore();
    await expect(
      dispatchSessionRpc({
        method: "session.append",
        params: { sessionId: "s", role: "user" },
        store: stub.store,
      }),
    ).rejects.toThrow(/Missing or invalid chunkText/);
  });

  test("whitespace-only sessionId throws -32602", async () => {
    const stub = makeStubStore();
    await expect(
      dispatchSessionRpc({
        method: "session.append",
        params: { sessionId: "   ", chunkText: "x", role: "user" },
        store: stub.store,
      }),
    ).rejects.toThrow(/Missing or invalid sessionId/);
  });

  test("non-string sessionId throws -32602", async () => {
    const stub = makeStubStore();
    await expect(
      dispatchSessionRpc({
        method: "session.append",
        params: { sessionId: 123, chunkText: "x", role: "user" },
        store: stub.store,
      }),
    ).rejects.toThrow(/Missing or invalid sessionId/);
  });

  test("invalid role surfaces specific error message", async () => {
    const stub = makeStubStore();
    await expect(
      dispatchSessionRpc({
        method: "session.append",
        params: { sessionId: "s", chunkText: "x", role: "system" },
        store: stub.store,
      }),
    ).rejects.toThrow("role must be user, assistant, or tool");
  });

  test("undefined params object throws -32602 on first required field", async () => {
    const stub = makeStubStore();
    await expect(
      dispatchSessionRpc({
        method: "session.append",
        params: undefined,
        store: stub.store,
      }),
    ).rejects.toThrow(/Missing or invalid sessionId/);
  });

  test("non-object params (e.g. array) throws -32602", async () => {
    const stub = makeStubStore();
    await expect(
      dispatchSessionRpc({
        method: "session.append",
        params: ["sess-1", "hello", "user"],
        store: stub.store,
      }),
    ).rejects.toThrow(SessionRpcError);
  });

  test("rpc code on validation error is -32602", async () => {
    const stub = makeStubStore();
    try {
      await dispatchSessionRpc({
        method: "session.append",
        params: { sessionId: "", chunkText: "x", role: "user" },
        store: stub.store,
      });
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(SessionRpcError);
      expect((err as SessionRpcError).rpcCode).toBe(-32602);
    }
  });
});

describe("session.recall", () => {
  test("returns the chunks the store yields", async () => {
    const stub = makeStubStore();
    const hit: SessionMemoryRecallHit = {
      chunkText: "h",
      role: "user",
      createdAt: 1,
      distance: 0.1,
    };
    stub.setRecallResult([hit]);
    const result = await dispatchSessionRpc({
      method: "session.recall",
      params: { sessionId: "s", query: "q" },
      store: stub.store,
    });
    expect(result).toEqual({ kind: "hit", value: { chunks: [hit] } });
  });

  test("defaults topK to 8 when not provided", async () => {
    const stub = makeStubStore();
    await dispatchSessionRpc({
      method: "session.recall",
      params: { sessionId: "s", query: "q" },
      store: stub.store,
    });
    expect(stub.recallCalls[0]?.topK).toBe(8);
  });

  test.each([
    ["clamps topK to upper bound 32", 999, 32],
    ["clamps topK to lower bound 1", 0, 1],
    ["floors fractional topK", 5.9, 5],
  ])("%s", async (_label, topK, expected) => {
    const stub = makeStubStore();
    await dispatchSessionRpc({
      method: "session.recall",
      params: { sessionId: "s", query: "q", topK },
      store: stub.store,
    });
    expect(stub.recallCalls[0]?.topK).toBe(expected);
  });

  test("non-finite topK (NaN, Infinity) falls back to default 8", async () => {
    const stub = makeStubStore();
    await dispatchSessionRpc({
      method: "session.recall",
      params: { sessionId: "s", query: "q", topK: Number.NaN },
      store: stub.store,
    });
    expect(stub.recallCalls[0]?.topK).toBe(8);

    await dispatchSessionRpc({
      method: "session.recall",
      params: { sessionId: "s", query: "q", topK: Number.POSITIVE_INFINITY },
      store: stub.store,
    });
    expect(stub.recallCalls[1]?.topK).toBe(8);
  });

  test("non-number topK (string) falls back to default 8", async () => {
    const stub = makeStubStore();
    await dispatchSessionRpc({
      method: "session.recall",
      params: { sessionId: "s", query: "q", topK: "16" },
      store: stub.store,
    });
    expect(stub.recallCalls[0]?.topK).toBe(8);
  });

  test("missing query throws -32602", async () => {
    const stub = makeStubStore();
    await expect(
      dispatchSessionRpc({
        method: "session.recall",
        params: { sessionId: "s" },
        store: stub.store,
      }),
    ).rejects.toThrow(/Missing or invalid query/);
  });
});

describe("session.list", () => {
  test("returns the store's sessions list verbatim", async () => {
    const stub = makeStubStore();
    const rows = [
      {
        sessionId: "a",
        lastWriteAt: 100,
        chunkCount: 2,
        title: "Fix login",
        pinned: true,
        pinnedAt: 9,
      },
      {
        sessionId: "b",
        lastWriteAt: 200,
        chunkCount: 5,
        title: null,
        pinned: false,
        pinnedAt: null,
      },
    ];
    stub.setSessions(rows);
    const result = await dispatchSessionRpc({
      method: "session.list",
      params: {},
      store: stub.store,
    });
    expect(result).toEqual({ kind: "hit", value: { sessions: rows } });
    expect(stub.listed).toBe(1);
  });

  test("returns empty list when the store is empty", async () => {
    const stub = makeStubStore();
    const result = await dispatchSessionRpc({
      method: "session.list",
      params: {},
      store: stub.store,
    });
    expect(result).toEqual({ kind: "hit", value: { sessions: [] } });
  });
});

describe("session.clear", () => {
  test("deletes a specific session when sessionId is provided", async () => {
    const stub = makeStubStore();
    stub.setSessions([
      { sessionId: "keep", lastWriteAt: 1, chunkCount: 1 },
      { sessionId: "drop", lastWriteAt: 2, chunkCount: 1 },
    ]);
    const result = await dispatchSessionRpc({
      method: "session.clear",
      params: { sessionId: "drop" },
      store: stub.store,
    });
    expect(result).toEqual({ kind: "hit", value: { ok: true, cleared: "drop" } });
    expect(stub.deleted).toEqual(["drop"]);
  });

  test("trims whitespace before deleting a specific session", async () => {
    const stub = makeStubStore();
    await dispatchSessionRpc({
      method: "session.clear",
      params: { sessionId: "  abc  " },
      store: stub.store,
    });
    expect(stub.deleted).toEqual(["abc"]);
  });

  test("clears all sessions when sessionId is missing", async () => {
    const stub = makeStubStore();
    stub.setSessions([
      { sessionId: "a", lastWriteAt: 1, chunkCount: 1 },
      { sessionId: "b", lastWriteAt: 2, chunkCount: 1 },
    ]);
    const result = await dispatchSessionRpc({
      method: "session.clear",
      params: {},
      store: stub.store,
    });
    // A pin protects its session from a no-id clear (owner ruling 2026-12-06): the store keeps pinned ones.
    expect(result).toEqual({ kind: "hit", value: { ok: true, cleared: "all", keptPinned: 2 } });
    expect(stub.clearUnpinnedCalls).toBe(1);
    expect(stub.deleted).toEqual([]);
  });

  test("clears all sessions when sessionId is whitespace-only", async () => {
    const stub = makeStubStore();
    stub.setSessions([{ sessionId: "x", lastWriteAt: 1, chunkCount: 1 }]);
    const result = await dispatchSessionRpc({
      method: "session.clear",
      params: { sessionId: "   " },
      store: stub.store,
    });
    expect(result).toEqual({ kind: "hit", value: { ok: true, cleared: "all", keptPinned: 2 } });
    expect(stub.clearUnpinnedCalls).toBe(1);
    expect(stub.deleted).toEqual([]);
  });

  test("clears all sessions when params is undefined", async () => {
    const stub = makeStubStore();
    stub.setSessions([{ sessionId: "only", lastWriteAt: 1, chunkCount: 1 }]);
    const result = await dispatchSessionRpc({
      method: "session.clear",
      params: undefined,
      store: stub.store,
    });
    expect(result).toEqual({ kind: "hit", value: { ok: true, cleared: "all", keptPinned: 2 } });
    expect(stub.clearUnpinnedCalls).toBe(1);
    expect(stub.deleted).toEqual([]);
  });

  test("clear-all on empty store returns ok with cleared:all and deletes nothing by id", async () => {
    const stub = makeStubStore();
    const result = await dispatchSessionRpc({
      method: "session.clear",
      params: {},
      store: stub.store,
    });
    expect(result).toEqual({ kind: "hit", value: { ok: true, cleared: "all", keptPinned: 2 } });
    expect(stub.deleted).toEqual([]);
  });

  test("non-string sessionId param falls through to clear-all", async () => {
    const stub = makeStubStore();
    stub.setSessions([{ sessionId: "only", lastWriteAt: 1, chunkCount: 1 }]);
    const result = await dispatchSessionRpc({
      method: "session.clear",
      params: { sessionId: 42 },
      store: stub.store,
    });
    expect(result).toEqual({ kind: "hit", value: { ok: true, cleared: "all", keptPinned: 2 } });
    expect(stub.clearUnpinnedCalls).toBe(1);
    expect(stub.deleted).toEqual([]);
  });
});

describe("session.setTitle / session.setPinned — the kind gate (I63)", () => {
  for (const kind of ["mcp", "unknown", "http", "chatops", "fleet", "push"] as const) {
    for (const method of ["session.setTitle", "session.setPinned"]) {
      test(`${method} refuses kind ${kind} before reading params`, async () => {
        const stub = makeStubStore();
        const call = dispatchSessionRpc({ method, params: { bogus: 1 }, store: stub.store, kind });
        await expect(call).rejects.toMatchObject({ rpcCode: -32000 });
        await expect(
          dispatchSessionRpc({ method, params: {}, store: stub.store, kind }),
        ).rejects.toThrow(/^ERR_SESSION_FORBIDDEN_CLIENT: /);
        expect(stub.titleCalls).toEqual([]);
        expect(stub.pinCalls).toEqual([]);
      });
    }
  }

  test("a call with no kind is refused (fail closed)", async () => {
    const stub = makeStubStore();
    await expect(
      dispatchSessionRpc({
        method: "session.setTitle",
        params: { sessionId: "s", title: "t" },
        store: stub.store,
      }),
    ).rejects.toMatchObject({ rpcCode: -32000 });
  });

  test("list, append, recall and clear stay open to every kind", async () => {
    const stub = makeStubStore();
    for (const [method, params] of [
      ["session.list", {}],
      ["session.append", { sessionId: "s", chunkText: "t", role: "user" }],
      ["session.recall", { sessionId: "s", query: "q" }],
      ["session.clear", { sessionId: "s" }],
    ] as const) {
      const out = await dispatchSessionRpc({ method, params, store: stub.store, kind: "mcp" });
      expect(out.kind).toBe("hit");
    }
  });
});

describe("session.setTitle", () => {
  async function setTitle(stub: StubStore, params: unknown): Promise<unknown> {
    return dispatchSessionRpc({
      method: "session.setTitle",
      params,
      store: stub.store,
      kind: "editor",
    });
  }

  test("stores a trimmed title and echoes it", async () => {
    const stub = makeStubStore();
    expect(await setTitle(stub, { sessionId: " s ", title: "  Fix login  " })).toEqual({
      kind: "hit",
      value: { ok: true, sessionId: "s", title: "Fix login" },
    });
    expect(stub.titleCalls).toEqual([{ sessionId: "s", title: "Fix login" }]);
  });

  test("null clears the title", async () => {
    const stub = makeStubStore();
    expect(await setTitle(stub, { sessionId: "s", title: null })).toEqual({
      kind: "hit",
      value: { ok: true, sessionId: "s", title: null },
    });
    expect(stub.titleCalls).toEqual([{ sessionId: "s", title: null }]);
  });

  test("200 characters is accepted; 201 is not", async () => {
    const stub = makeStubStore();
    await setTitle(stub, { sessionId: "s", title: "x".repeat(200) });
    expect(stub.titleCalls).toHaveLength(1);
    await expect(setTitle(stub, { sessionId: "s", title: "x".repeat(201) })).rejects.toMatchObject({
      rpcCode: -32602,
    });
  });

  for (const [label, title] of [
    ["an empty title", ""],
    ["a blank title", "   "],
    ["a line break", "a\nb"],
    ["a tab", "a\tb"],
    ["a DEL", "a\u007fb"],
    ["a number", 5],
    ["a missing title", undefined],
  ] as const) {
    test(`${label} is -32602 and stores nothing`, async () => {
      const stub = makeStubStore();
      const params = title === undefined ? { sessionId: "s" } : { sessionId: "s", title };
      await expect(setTitle(stub, params)).rejects.toMatchObject({ rpcCode: -32602 });
      expect(stub.titleCalls).toEqual([]);
    });
  }

  test("an unknown parameter is -32602", async () => {
    const stub = makeStubStore();
    await expect(setTitle(stub, { sessionId: "s", title: "t", x: 1 })).rejects.toMatchObject({
      rpcCode: -32602,
    });
  });

  test("a missing session is -32602 ERR_SESSION_NOT_FOUND", async () => {
    const stub = makeStubStore();
    stub.setFound(false);
    const call = setTitle(stub, { sessionId: "gone", title: "t" });
    await expect(call).rejects.toMatchObject({ rpcCode: -32602 });
    await expect(setTitle(stub, { sessionId: "gone", title: "t" })).rejects.toThrow(
      /^ERR_SESSION_NOT_FOUND: /,
    );
  });
});

describe("session.setPinned", () => {
  async function setPinned(stub: StubStore, params: unknown): Promise<unknown> {
    return dispatchSessionRpc({
      method: "session.setPinned",
      params,
      store: stub.store,
      kind: "cli",
    });
  }

  test("pins and returns pinnedAt", async () => {
    const stub = makeStubStore();
    expect(await setPinned(stub, { sessionId: "s", pinned: true })).toEqual({
      kind: "hit",
      value: { ok: true, sessionId: "s", pinned: true, pinnedAt: 1234 },
    });
    expect(stub.pinCalls).toEqual([{ sessionId: "s", pinned: true }]);
  });

  test("unpins and returns a null pinnedAt", async () => {
    const stub = makeStubStore();
    expect(await setPinned(stub, { sessionId: "s", pinned: false })).toEqual({
      kind: "hit",
      value: { ok: true, sessionId: "s", pinned: false, pinnedAt: null },
    });
  });

  for (const [label, params] of [
    ['the string "true"', { sessionId: "s", pinned: "true" }],
    ["a missing pinned", { sessionId: "s" }],
    ["a missing sessionId", { pinned: true }],
    ["an unknown parameter", { sessionId: "s", pinned: true, x: 1 }],
  ] as const) {
    test(`${label} is -32602 and pins nothing`, async () => {
      const stub = makeStubStore();
      await expect(setPinned(stub, params)).rejects.toMatchObject({ rpcCode: -32602 });
      expect(stub.pinCalls).toEqual([]);
    });
  }

  for (const params of [null, [], "s"]) {
    test(`params ${JSON.stringify(params)} is -32602`, async () => {
      const stub = makeStubStore();
      await expect(setPinned(stub, params)).rejects.toMatchObject({ rpcCode: -32602 });
      expect(stub.pinCalls).toEqual([]);
    });
  }

  test("a missing session is ERR_SESSION_NOT_FOUND", async () => {
    const stub = makeStubStore();
    stub.setFound(false);
    await expect(setPinned(stub, { sessionId: "gone", pinned: true })).rejects.toThrow(
      /^ERR_SESSION_NOT_FOUND: /,
    );
  });
});
