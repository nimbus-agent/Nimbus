import { Database } from "bun:sqlite";
import { describe, expect, it, mock, test } from "bun:test";
import { LocalIndex } from "../index/local-index.ts";
import { AgentsRpcError, dispatchAgentsRpc } from "./agents-rpc.ts";
import { freshDb, makeCtx } from "./testing/agents-rpc.test-helpers.ts";
import { notifyCalls } from "./testing/notify-calls.test-helpers.ts";

/**
 * Polls a ctx.notify mock until `eventName` is observed or the deadline passes.
 * Deterministic replacement for fixed sleeps (the briefReady notify may fire
 * after the dispatch promise resolves; a fixed wait flakes under load).
 */
async function waitForNotify(
  notify: unknown,
  eventName: string,
  timeoutMs = 5_000,
): Promise<boolean> {
  const calls = notifyCalls(notify);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (calls.some((c) => c[0] === eventName)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

describe("dispatchAgentsRpc", () => {
  test("returns kind:miss for unknown methods", async () => {
    const out = await dispatchAgentsRpc("agents.unknown", {}, makeCtx(freshDb()));
    expect(out.kind).toBe("miss");
  });

  test("agents.expert returns a sessionId synchronously", async () => {
    const out = await dispatchAgentsRpc(
      "agents.expert",
      { topicOrFile: "src/x.ts" },
      makeCtx(freshDb()),
    );
    expect(out.kind).toBe("hit");
    if (out.kind === "hit") {
      const v = out.value as { sessionId: string };
      expect(typeof v.sessionId).toBe("string");
      expect(v.sessionId.length).toBeGreaterThan(0);
    }
  });

  test("agents.expert validates topicOrFile is a non-empty string", async () => {
    await expect(
      dispatchAgentsRpc("agents.expert", { topicOrFile: "" }, makeCtx(freshDb())),
    ).rejects.toBeInstanceOf(AgentsRpcError);
    await expect(dispatchAgentsRpc("agents.expert", {}, makeCtx(freshDb()))).rejects.toBeInstanceOf(
      AgentsRpcError,
    );
  });

  test("agents.expert rejects array payloads with the requires-object message", async () => {
    await expect(
      dispatchAgentsRpc("agents.expert", ["not", "an", "object"], makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      // The message now names both arms — `expert` grew an `itemUrl` arm, and a message
      // that mentioned only `topicOrFile` would send a caller to the wrong one.
      message: expect.stringContaining("exactly one of { topicOrFile } or { itemUrl }"),
    });
  });

  test("agents.expert requires exactly one arm", async () => {
    const ctx = makeCtx(freshDb());
    for (const params of [
      {},
      { topicOrFile: "x", itemUrl: "https://acme.atlassian.net/browse/A-1" },
    ]) {
      await expect(dispatchAgentsRpc("agents.expert", params, ctx)).rejects.toThrow(/exactly one/);
    }
    for (const params of [
      { topicOrFile: "x" },
      { itemUrl: "https://acme.atlassian.net/browse/A-1" },
    ]) {
      expect((await dispatchAgentsRpc("agents.expert", params, ctx)).kind).toBe("hit");
    }
  });

  test("agents.expert eventually emits expert.briefReady", async () => {
    const ctx = makeCtx(freshDb());
    await dispatchAgentsRpc("agents.expert", { topicOrFile: "x" }, ctx);
    expect(await waitForNotify(ctx.notify, "expert.briefReady")).toBe(true);
  });
});

describe("dispatchAgentsRpc — agents.impact", () => {
  test("agents.impact returns a sessionId synchronously", async () => {
    const out = await dispatchAgentsRpc(
      "agents.impact",
      { fileOrPrUrl: "src/x.ts" },
      makeCtx(freshDb()),
    );
    expect(out.kind).toBe("hit");
    if (out.kind === "hit") {
      const v = out.value as { sessionId: string };
      expect(typeof v.sessionId).toBe("string");
      expect(v.sessionId.length).toBeGreaterThan(0);
    }
  });

  test("agents.impact validates fileOrPrUrl is a non-empty string", async () => {
    await expect(
      dispatchAgentsRpc("agents.impact", { fileOrPrUrl: "" }, makeCtx(freshDb())),
    ).rejects.toBeInstanceOf(AgentsRpcError);
    await expect(dispatchAgentsRpc("agents.impact", {}, makeCtx(freshDb()))).rejects.toBeInstanceOf(
      AgentsRpcError,
    );
  });

  test("agents.impact rejects array payloads with a clear message", async () => {
    await expect(
      dispatchAgentsRpc("agents.impact", ["not", "an", "object"], makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("requires { fileOrPrUrl: string }"),
    });
  });

  test("agents.impact validates depth is an integer in 1..5", async () => {
    await expect(
      dispatchAgentsRpc("agents.impact", { fileOrPrUrl: "x", depth: 0 }, makeCtx(freshDb())),
    ).rejects.toBeInstanceOf(AgentsRpcError);
    await expect(
      dispatchAgentsRpc("agents.impact", { fileOrPrUrl: "x", depth: 6 }, makeCtx(freshDb())),
    ).rejects.toBeInstanceOf(AgentsRpcError);
  });

  test("agents.impact validates service if provided is a non-empty string", async () => {
    await expect(
      dispatchAgentsRpc("agents.impact", { fileOrPrUrl: "x", service: "" }, makeCtx(freshDb())),
    ).rejects.toBeInstanceOf(AgentsRpcError);
  });

  test("agents.impact eventually emits impact.briefReady", async () => {
    const ctx = makeCtx(freshDb());
    await dispatchAgentsRpc("agents.impact", { fileOrPrUrl: "x" }, ctx);
    expect(await waitForNotify(ctx.notify, "impact.briefReady")).toBe(true);
  });
});

describe("dispatchAgentsRpc — agents.catchup", () => {
  test("agents.catchup returns a sessionId synchronously", async () => {
    const out = await dispatchAgentsRpc("agents.catchup", {}, makeCtx(freshDb()));
    expect(out.kind).toBe("hit");
    if (out.kind === "hit") {
      const v = out.value as { sessionId: string };
      expect(typeof v.sessionId).toBe("string");
      expect(v.sessionId.length).toBeGreaterThan(0);
    }
  });

  test("agents.catchup accepts an empty object (defaults to sinceMs = 3 days)", async () => {
    const out = await dispatchAgentsRpc("agents.catchup", {}, makeCtx(freshDb()));
    expect(out.kind).toBe("hit");
  });

  test("agents.catchup rejects array payloads with a clear message", async () => {
    await expect(
      dispatchAgentsRpc("agents.catchup", ["not", "an", "object"], makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("requires an object payload"),
    });
  });

  test("agents.catchup validates sinceMs is a non-negative integer ≤ 90 days", async () => {
    await expect(
      dispatchAgentsRpc("agents.catchup", { sinceMs: -1 }, makeCtx(freshDb())),
    ).rejects.toBeInstanceOf(AgentsRpcError);
    await expect(
      dispatchAgentsRpc(
        "agents.catchup",
        { sinceMs: 91 * 24 * 60 * 60 * 1000 },
        makeCtx(freshDb()),
      ),
    ).rejects.toBeInstanceOf(AgentsRpcError);
    await expect(
      dispatchAgentsRpc("agents.catchup", { sinceMs: 1.5 }, makeCtx(freshDb())),
    ).rejects.toBeInstanceOf(AgentsRpcError);
  });

  test("agents.catchup validates service if provided is a non-empty string ≤ 64 chars", async () => {
    await expect(
      dispatchAgentsRpc("agents.catchup", { service: "" }, makeCtx(freshDb())),
    ).rejects.toBeInstanceOf(AgentsRpcError);
    await expect(
      dispatchAgentsRpc("agents.catchup", { service: "x".repeat(65) }, makeCtx(freshDb())),
    ).rejects.toBeInstanceOf(AgentsRpcError);
  });

  test("agents.catchup eventually emits catchup.briefReady", async () => {
    const ctx = makeCtx(freshDb());
    await dispatchAgentsRpc("agents.catchup", {}, ctx);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const calls = notifyCalls(ctx.notify);
      if (calls.some((c) => c[0] === "catchup.briefReady")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const calls = notifyCalls(ctx.notify);
    const briefReady = calls.find((c) => c[0] === "catchup.briefReady");
    expect(briefReady).toBeDefined();
  });
});

describe("agents.ghost / conflicts / huddle dispatch", () => {
  function ctxWithFederation() {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const index = new LocalIndex(db);
    return {
      db,
      notify: mock(() => {}),
      index,
      selfIdentity: { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) },
      sendOverWire: async () => ({ kind: "ok" as const, response: { items: [] } }),
    };
  }

  it("agents.ghost returns a sessionId (hit)", async () => {
    const out = await dispatchAgentsRpc("agents.ghost", { file: "auth.ts" }, ctxWithFederation());
    expect(out.kind).toBe("hit");
  });

  it("agents.conflicts validates the file param", async () => {
    await expect(dispatchAgentsRpc("agents.conflicts", {}, ctxWithFederation())).rejects.toThrow();
  });

  it("agents.huddle works with no file param", async () => {
    const out = await dispatchAgentsRpc("agents.huddle", { sinceMs: 1000 }, ctxWithFederation());
    expect(out.kind).toBe("hit");
  });

  it("agents.ghost accepts namespaces array", async () => {
    const out = await dispatchAgentsRpc(
      "agents.ghost",
      { file: "auth.ts", namespaces: ["a", "b"] },
      ctxWithFederation(),
    );
    expect(out.kind).toBe("hit");
  });

  it("agents.ghost without federation deps still returns a brief (degraded)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const out = await dispatchAgentsRpc(
      "agents.ghost",
      { file: "auth.ts" },
      { db, notify: mock(() => {}) },
    );
    expect(out.kind).toBe("hit");
  });

  it("agents.conflicts returns a hit for a valid file", async () => {
    const out = await dispatchAgentsRpc(
      "agents.conflicts",
      { file: "src/x.ts" },
      ctxWithFederation(),
    );
    expect(out.kind).toBe("hit");
  });

  it("agents.ghost rejects an empty file", async () => {
    await expect(
      dispatchAgentsRpc("agents.ghost", { file: "   " }, ctxWithFederation()),
    ).rejects.toThrow();
  });

  it("agents.ghost rejects a file over the length limit", async () => {
    await expect(
      dispatchAgentsRpc("agents.ghost", { file: "a".repeat(3000) }, ctxWithFederation()),
    ).rejects.toThrow();
  });

  it("agents.ghost rejects an empty-string namespace", async () => {
    await expect(
      dispatchAgentsRpc("agents.ghost", { file: "x.ts", namespaces: [""] }, ctxWithFederation()),
    ).rejects.toThrow();
  });

  it("agents.ghost accepts a singular namespace string", async () => {
    const out = await dispatchAgentsRpc(
      "agents.ghost",
      { file: "x.ts", namespace: "single" },
      ctxWithFederation(),
    );
    expect(out.kind).toBe("hit");
  });

  it("agents.huddle rejects a negative sinceMs", async () => {
    await expect(
      dispatchAgentsRpc("agents.huddle", { sinceMs: -5 }, ctxWithFederation()),
    ).rejects.toThrow();
  });

  it("agents.huddle rejects a too-large sinceMs", async () => {
    await expect(
      dispatchAgentsRpc(
        "agents.huddle",
        { sinceMs: 999 * 24 * 60 * 60 * 1000 },
        ctxWithFederation(),
      ),
    ).rejects.toThrow();
  });

  it(
    "agents.huddle still rejects sinceMs above the shared 90-day bound (200 days) — proves " +
      "agents.negotiate's own 365-day bound did not leak into the shared MAX_SINCE_MS",
    async () => {
      await expect(
        dispatchAgentsRpc(
          "agents.huddle",
          { sinceMs: 200 * 24 * 60 * 60 * 1000 },
          ctxWithFederation(),
        ),
      ).rejects.toMatchObject({
        rpcCode: -32602,
        message: expect.stringContaining("90 days"),
      });
    },
  );
});

describe("dispatchAgentsRpc — agents.decisions", () => {
  test("agents.decisions rejects a non-integer sinceMs", async () => {
    await expect(
      dispatchAgentsRpc("agents.decisions", { sinceMs: 1.5 }, makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("sinceMs"),
    });
  });

  test("agents.decisions rejects minConfidence outside 0..1", async () => {
    await expect(
      dispatchAgentsRpc("agents.decisions", { minConfidence: 2 }, makeCtx(freshDb())),
    ).rejects.toMatchObject({
      rpcCode: -32602,
      message: expect.stringContaining("minConfidence"),
    });
  });

  test("agents.decisions returns a sessionId for valid params", async () => {
    const out = await dispatchAgentsRpc("agents.decisions", { sinceMs: 0 }, makeCtx(freshDb()));
    expect(out.kind).toBe("hit");
    if (out.kind === "hit") {
      const v = out.value as { sessionId: string };
      expect(v.sessionId).toMatch(/^decisions/);
    }
  });
});

test("dispatchAgentsRpc accepts and retains a caller descriptor", async () => {
  const db = freshDb();
  const seen: unknown[] = [];
  const ctx = {
    ...makeCtx(db),
    caller: { clientId: "c1", kind: "mcp" as const },
    notify: (m: string, p: unknown) => {
      seen.push({ m, p });
    },
  };
  const out = await dispatchAgentsRpc("agents.expert", { topicOrFile: "x" }, ctx);
  expect(out.kind).toBe("hit");
  expect(ctx.caller.kind).toBe("mcp");
});
