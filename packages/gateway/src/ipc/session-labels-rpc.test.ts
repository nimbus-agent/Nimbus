import { describe, expect, test } from "bun:test";

import { dispatchSessionRpc } from "./session-rpc.ts";
import { makeStubStore, type StubStore } from "./testing/session-store-stub.test-helpers.ts";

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
    ["a C1 control (U+0085)", "a\u0085b"],
    ["a C1 control (U+009B, CSI)", "a\u009bb"],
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
