import { describe, expect, test } from "bun:test";
import type { EmbeddingReadiness } from "../../embedding/embedding-readiness.ts";
import { resetAgentLimitsForTests, setAgentLimits } from "../../engine/agent-limits.ts";
import { GatewayAgentUnavailableError } from "../../engine/gateway-agent-error.ts";
import { ConsentCoordinatorImpl } from "../consent.ts";
import { workflowRegistryKey } from "../workflow-cancel.ts";
import type { ServerCtx } from "./context.ts";
import {
  dispatchAgentInvoke,
  dispatchEngineAskStream,
  dispatchWorkflowRunRpc,
  rpcConsentRespond,
  rpcGatewayPing,
} from "./inline-handlers.ts";
import { RpcMethodError } from "./rpc-error.ts";
import {
  makeCtx,
  makeSession,
  readiness,
  setupInlineHandlersTests,
} from "./testing/inline-handlers.test-helpers.ts";

const { makeIndex } = setupInlineHandlersTests();

describe("rpcGatewayPing", () => {
  test("returns version + uptime + agentLimits without drift by default", () => {
    const ctx = makeCtx();
    const r = rpcGatewayPing(ctx, {}) as Record<string, unknown>;
    expect(r["version"]).toBe("0.0.0-test");
    expect(typeof r["uptime"]).toBe("number");
    expect((r["uptime"] as number) >= 0).toBe(true);
    expect(r["agentLimits"]).toMatchObject({
      maxAgentDepth: expect.any(Number),
      maxToolCallsPerSession: expect.any(Number),
    });
    expect(r["drift"]).toBeUndefined();
  });

  test("agentLimits reports the boot-resolved limits (TOML-aware), not the env snapshot", () => {
    setAgentLimits({ maxAgentDepth: 7, maxToolCallsPerSession: 120 });
    try {
      const r = rpcGatewayPing(makeCtx(), {}) as Record<string, unknown>;
      expect(r["agentLimits"]).toEqual({ maxAgentDepth: 7, maxToolCallsPerSession: 120 });
    } finally {
      resetAgentLimitsForTests();
    }
  });

  test("includes embedding-status extras when provider is wired", () => {
    const ctx = makeCtx({ getEmbeddingStatus: () => ({ embedding: { mode: "minilm" } }) });
    const r = rpcGatewayPing(ctx, {}) as Record<string, unknown>;
    expect((r["embedding"] as Record<string, unknown>)["mode"]).toBe("minilm");
  });

  test("includeDrift: true with no localIndex returns the not-available drift hint", () => {
    const ctx = makeCtx();
    const r = rpcGatewayPing(ctx, { includeDrift: true }) as {
      drift: { lines: readonly string[] };
    };
    expect(r.drift.lines[0]).toContain("Local index is not available");
  });

  test("includeDrift: true with localIndex calls driftHintsFromIndex", () => {
    const ctx = makeCtx({ localIndex: makeIndex() });
    const r = rpcGatewayPing(ctx, { includeDrift: true }) as { drift: { lines: string[] } };
    expect(Array.isArray(r.drift.lines)).toBe(true);
  });

  test("non-record params are treated as no params", () => {
    const ctx = makeCtx();
    const r = rpcGatewayPing(ctx, null) as Record<string, unknown>;
    expect(r["drift"]).toBeUndefined();
  });
});

describe("rpcConsentRespond", () => {
  test("invalid params surface as RpcMethodError", () => {
    const ctx = makeCtx();
    expect(() => rpcConsentRespond(ctx, "client-1", { bogus: true })).toThrow(RpcMethodError);
  });
});

describe("dispatchEngineAskStream", () => {
  test("no agent handler -> -32603", () => {
    const ctx = makeCtx();
    const { session } = makeSession();
    expect(() => dispatchEngineAskStream(ctx, session, "c", { input: "hi" })).toThrow(
      /No agent handler configured/,
    );
  });

  test("returns streamId when handler is present", async () => {
    const handler = async (): Promise<{ reply: string }> => ({ reply: "done" });
    const ctx = makeCtx({ agentInvokeHandler: handler });
    const { session } = makeSession();
    const r = await dispatchEngineAskStream(ctx, session, "c", { input: "hi", sessionId: "s1" });
    expect(typeof r.streamId).toBe("string");
    expect(r.streamId.length).toBeGreaterThan(0);
  });
});

describe("rpcGatewayPing — embedding readiness", () => {
  test("reports the live warm-up state so a client can render real progress", () => {
    const ctx = makeCtx({
      getEmbeddingStatus: () => ({
        embeddingBackfill: null,
        embedding: readiness({
          state: "warming",
          elapsedMs: 4_000,
          download: { file: "model.onnx", loadedBytes: 10, totalBytes: 40, percent: 25 },
        }),
      }),
    });
    const r = rpcGatewayPing(ctx, {}) as Record<string, unknown>;
    const emb = r["embedding"] as EmbeddingReadiness;
    expect(emb.state).toBe("warming");
    expect(emb.download?.percent).toBe(25);
    expect(emb.elapsedMs).toBe(4_000);
  });
});

// ---------------------------------------------------------------------------
// Error mapping and malformed-params arms. `GatewayAgentUnavailableError` is the one engine error
// that carries user-facing guidance (no LLM configured, a revoked key, a quota) — both entry
// points must surface it as the -32000 the clients key on, and must NOT launder any other error
// into that code.
// ---------------------------------------------------------------------------

describe("inline handlers — agent-unavailable mapping and malformed params", () => {
  test("agent.invoke maps GatewayAgentUnavailableError to -32000 carrying its guidance", async () => {
    const unavailable = new GatewayAgentUnavailableError({ reason: "rate_limited" });
    const ctx = makeCtx({
      agentInvokeHandler: async () => {
        throw unavailable;
      },
    });
    const { session } = makeSession();
    let thrown: unknown;
    try {
      await dispatchAgentInvoke(ctx, session, "c", { input: "hi" });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(RpcMethodError);
    expect((thrown as RpcMethodError).rpcCode).toBe(-32000);
    expect((thrown as RpcMethodError).message).toBe(unavailable.message);
  });

  test("agent.invoke rethrows any OTHER error unchanged rather than mapping it", async () => {
    const boom = new Error("engine exploded");
    const ctx = makeCtx({
      agentInvokeHandler: async () => {
        throw boom;
      },
    });
    const { session } = makeSession();
    let thrown: unknown;
    try {
      await dispatchAgentInvoke(ctx, session, "c", { input: "hi" });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBe(boom);
    expect(thrown).not.toBeInstanceOf(RpcMethodError);
  });

  test("agent.invoke with non-record params runs with an empty input, not a crash", async () => {
    // Without a handler the echo reply quotes the input verbatim, so an empty tail proves the
    // non-record params fell back to "" rather than to a stringified `null`.
    const noHandler = makeCtx();
    const { session } = makeSession();
    const echo = (await dispatchAgentInvoke(noHandler, session, "c", null)) as {
      reply: string;
      stream: boolean;
    };
    expect(echo.reply).toBe("Agent invoke is not configured (no handler). Echo: ");
    expect(echo.stream).toBe(false);

    let captured: Record<string, unknown> | undefined;
    const withHandler = makeCtx({
      agentInvokeHandler: async (p: unknown) => {
        captured = p as Record<string, unknown>;
        return { reply: "ok" };
      },
    });
    await dispatchAgentInvoke(withHandler, session, "c", "not-an-object");
    expect(captured?.["input"]).toBe("");
    expect(captured?.["stream"]).toBe(false);
  });

  test("workflow.run maps GatewayAgentUnavailableError to -32000 and still unregisters", async () => {
    const unavailable = new GatewayAgentUnavailableError({ reason: "no_api_key" });
    const ctx = makeCtx({
      localIndex: makeIndex(),
      workflowRunHandler: async () => {
        throw unavailable;
      },
    });
    const { session } = makeSession();
    let thrown: unknown;
    try {
      await dispatchWorkflowRunRpc(ctx, "client-1", session, { name: "n", streamId: "wf-u" });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(RpcMethodError);
    expect((thrown as RpcMethodError).rpcCode).toBe(-32000);
    expect((thrown as RpcMethodError).message).toBe(unavailable.message);
    expect(ctx.streamRegistry.has(workflowRegistryKey("client-1", "wf-u"))).toBe(false);
  });

  test("workflow.run with non-record params is refused as a missing name (-32602)", async () => {
    let called = false;
    const ctx = makeCtx({
      localIndex: makeIndex(),
      workflowRunHandler: async () => {
        called = true;
        return {};
      },
    });
    const { session } = makeSession();
    let thrown: unknown;
    try {
      await dispatchWorkflowRunRpc(ctx, "c", session, null);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(RpcMethodError);
    expect((thrown as RpcMethodError).rpcCode).toBe(-32602);
    expect((thrown as RpcMethodError).message).toBe("Missing or invalid name");
    expect(called).toBe(false);
  });

  test("engine.askStream with non-record params hands the handler an empty input", async () => {
    let resolveCall: ((p: Record<string, unknown>) => void) | undefined;
    const called = new Promise<Record<string, unknown>>((res) => {
      resolveCall = res;
    });
    const ctx = makeCtx({
      agentInvokeHandler: async (p: unknown) => {
        resolveCall?.(p as Record<string, unknown>);
        return { reply: "done" };
      },
    });
    const { session } = makeSession();
    const r = await dispatchEngineAskStream(ctx, session, "c", 42);
    expect(r.streamId.length).toBeGreaterThan(0);
    const captured = await called;
    expect(captured["input"]).toBe("");
    expect(captured["sessionId"]).toBeUndefined();
  });
});

describe("rpcConsentRespond — the accepted answer", () => {
  function ctxWithLiveConsent(): { ctx: ServerCtx; sent: unknown[] } {
    const sent: unknown[] = [];
    const ctx: ServerCtx = {
      ...makeCtx(),
      consentImpl: new ConsentCoordinatorImpl(() => (n: unknown) => {
        sent.push(n);
      }),
    };
    return { ctx, sent };
  }

  test("the requesting client's answer resolves the pending consent and returns ok", async () => {
    const { ctx, sent } = ctxWithLiveConsent();
    const pending = ctx.consentImpl.requestConsent("client-1", {
      requestId: "req-1",
      prompt: "Send it?",
    });
    expect(sent).toHaveLength(1);
    expect(rpcConsentRespond(ctx, "client-1", { requestId: "req-1", approved: true })).toEqual({
      ok: true,
    });
    expect(await pending).toEqual({ approved: true, answerSource: "unknown" });
  });

  test("another client cannot answer it — the request stays pending for its owner", async () => {
    const { ctx } = ctxWithLiveConsent();
    const pending = ctx.consentImpl.requestConsent("client-1", {
      requestId: "req-2",
      prompt: "Delete it?",
    });
    let thrown: unknown;
    try {
      rpcConsentRespond(ctx, "client-2", { requestId: "req-2", approved: true });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(RpcMethodError);
    expect((thrown as RpcMethodError).rpcCode).toBe(-32602);
    expect((thrown as RpcMethodError).message).toBe("Unknown or foreign consent request");
    // The rightful owner can still answer — the foreign attempt consumed nothing.
    expect(rpcConsentRespond(ctx, "client-1", { requestId: "req-2", approved: false })).toEqual({
      ok: true,
    });
    expect(await pending).toEqual({ approved: false, answerSource: "unknown" });
  });
});

describe("agent.gasLimitReached — unicast to the acting session only", () => {
  type Notify = (e: { limit: "steps"; cap: number; used: number }) => void;

  test("only the session that invoked the turn receives it; nothing is broadcast", async () => {
    const broadcasts: unknown[] = [];
    const handler = async (payload: unknown): Promise<{ reply: string }> => {
      const rec = payload as Record<string, unknown>;
      if (rec["input"] === "exhaust") {
        (rec["notifyGasLimit"] as Notify)({ limit: "steps", cap: 20, used: 20 });
      }
      return { reply: "ok" };
    };
    const ctx: ServerCtx = {
      ...makeCtx({ agentInvokeHandler: handler }),
      broadcastNotification: (m: string, p: Record<string, unknown>) => {
        broadcasts.push({ m, p });
      },
    };
    const a = makeSession();
    const b = makeSession();
    await dispatchAgentInvoke(ctx, b.session, "client-b", { input: "normal" });
    await dispatchAgentInvoke(ctx, a.session, "client-a", {
      input: "exhaust",
      stream: true,
      streamId: "s-1",
    });
    expect(a.notifications).toEqual([
      {
        jsonrpc: "2.0",
        method: "agent.gasLimitReached",
        params: { limit: "steps", cap: 20, used: 20, streamId: "s-1" },
      },
    ]);
    expect(b.notifications).toEqual([]);
    expect(broadcasts).toEqual([]);
  });

  test("a non-streaming turn still gets it, with no streamId", async () => {
    const handler = async (payload: unknown): Promise<{ reply: string }> => {
      ((payload as Record<string, unknown>)["notifyGasLimit"] as Notify)({
        limit: "steps",
        cap: 5,
        used: 6,
      });
      return { reply: "ok" };
    };
    const ctx = makeCtx({ agentInvokeHandler: handler });
    const { session, notifications } = makeSession();
    await dispatchAgentInvoke(ctx, session, "c", { input: "x" });
    expect(notifications).toEqual([
      {
        jsonrpc: "2.0",
        method: "agent.gasLimitReached",
        params: { limit: "steps", cap: 5, used: 6 },
      },
    ]);
  });
});
