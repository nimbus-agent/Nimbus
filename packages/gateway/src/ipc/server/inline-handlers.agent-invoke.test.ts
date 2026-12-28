import { describe, expect, test } from "bun:test";
import { dispatchAgentInvoke, dispatchEngineAskStream } from "./inline-handlers.ts";
import {
  makeCtx,
  makeSession,
  setupInlineHandlersTests,
} from "./testing/inline-handlers.test-helpers.ts";

setupInlineHandlersTests();

describe("dispatchAgentInvoke", () => {
  test("returns the echo reply when no handler is configured", async () => {
    const ctx = makeCtx();
    const { session } = makeSession();
    const r = (await dispatchAgentInvoke(ctx, session, "client-1", { input: "hello" })) as {
      reply: string;
      stream: boolean;
    };
    expect(r.reply).toContain("Agent invoke is not configured");
    expect(r.reply).toContain("hello");
    expect(r.stream).toBe(false);
  });

  test("invokes handler with parsed sessionId + agent + stream flag", async () => {
    let captured: Record<string, unknown> | undefined;
    const handler = async (payload: unknown): Promise<{ reply: string }> => {
      captured = payload as Record<string, unknown>;
      return { reply: "ok" };
    };
    const ctx = makeCtx({ agentInvokeHandler: handler, clientKind: "cli" });
    const { session, notifications } = makeSession();
    const r = (await dispatchAgentInvoke(ctx, session, "client-1", {
      input: "hi",
      stream: true,
      sessionId: "s1",
      agent: "devops",
    })) as { reply: string };
    expect(r.reply).toBe("ok");
    expect(captured?.["clientId"]).toBe("client-1");
    expect(captured?.["sessionId"]).toBe("s1");
    expect(captured?.["agent"]).toBe("devops");
    expect(captured?.["stream"]).toBe(true);

    const sendChunk = captured?.["sendChunk"] as (text: string) => void;
    sendChunk("chunk-1");
    expect(notifications).toHaveLength(1);
    expect((notifications[0] as { method: string }).method).toBe("agent.chunk");
  });

  test("non-streaming sendChunk is a no-op", async () => {
    let sendChunk: ((t: string) => void) | undefined;
    const handler = async (payload: unknown): Promise<{ reply: string }> => {
      sendChunk = (payload as { sendChunk: (t: string) => void }).sendChunk;
      return { reply: "ok" };
    };
    const ctx = makeCtx({ agentInvokeHandler: handler });
    const { session, notifications } = makeSession();
    await dispatchAgentInvoke(ctx, session, "client-1", { input: "x", stream: false });
    sendChunk?.("text-suppressed");
    expect(notifications).toHaveLength(0);
  });

  test("whitespace-only sessionId / agent become undefined", async () => {
    let captured: Record<string, unknown> | undefined;
    const handler = async (p: unknown): Promise<{ reply: string }> => {
      captured = p as Record<string, unknown>;
      return { reply: "ok" };
    };
    const ctx = makeCtx({ agentInvokeHandler: handler });
    const { session } = makeSession();
    await dispatchAgentInvoke(ctx, session, "c", { input: "x", sessionId: "   ", agent: "" });
    expect(captured?.["sessionId"]).toBeUndefined();
    expect(captured?.["agent"]).toBeUndefined();
  });

  test("agent.chunk carries streamId when the caller supplies one", async () => {
    let captured: Record<string, unknown> | undefined;
    const handler = async (payload: unknown): Promise<{ reply: string }> => {
      captured = payload as Record<string, unknown>;
      return { reply: "ok" };
    };
    const ctx = makeCtx({ agentInvokeHandler: handler, clientKind: "cli" });
    const { session, notifications } = makeSession();
    await dispatchAgentInvoke(ctx, session, "client-1", {
      input: "hi",
      stream: true,
      streamId: "sid-1",
    });
    const sendChunk = captured?.["sendChunk"] as (t: string) => void;
    sendChunk("chunk-1");
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toEqual({
      jsonrpc: "2.0",
      method: "agent.chunk",
      params: { streamId: "sid-1", text: "chunk-1" },
    });
  });

  test("agent.chunk params are unchanged when no streamId is supplied", async () => {
    let captured: Record<string, unknown> | undefined;
    const handler = async (payload: unknown): Promise<{ reply: string }> => {
      captured = payload as Record<string, unknown>;
      return { reply: "ok" };
    };
    const ctx = makeCtx({ agentInvokeHandler: handler, clientKind: "cli" });
    const { session, notifications } = makeSession();
    await dispatchAgentInvoke(ctx, session, "client-1", { input: "hi", stream: true });
    const sendChunk = captured?.["sendChunk"] as (t: string) => void;
    sendChunk("chunk-1");
    expect(notifications[0]).toEqual({
      jsonrpc: "2.0",
      method: "agent.chunk",
      params: { text: "chunk-1" },
    });
  });

  test("whitespace-only streamId is treated as absent", async () => {
    let captured: Record<string, unknown> | undefined;
    const handler = async (payload: unknown): Promise<{ reply: string }> => {
      captured = payload as Record<string, unknown>;
      return { reply: "ok" };
    };
    const ctx = makeCtx({ agentInvokeHandler: handler, clientKind: "cli" });
    const { session, notifications } = makeSession();
    await dispatchAgentInvoke(ctx, session, "client-1", {
      input: "hi",
      stream: true,
      streamId: "   ",
    });
    const sendChunk = captured?.["sendChunk"] as (t: string) => void;
    sendChunk("c");
    expect(notifications[0]).toEqual({
      jsonrpc: "2.0",
      method: "agent.chunk",
      params: { text: "c" },
    });
  });
});

// ---------------------------------------------------------------------------
// Devil's-advocate mode (`nimbus ask --devil`) crosses the IPC boundary on TWO methods.
// `agent.invoke` and `engine.askStream` are separate dispatchers that resolve the same
// `getAgentInvokeHandler()`, each parsing its own params record — so wiring the flag into one
// leaves it silently inert on the other, and `engine.askStream` is the path the desktop UI and
// the VS Code extension use. Both are asserted here for that reason.
// ---------------------------------------------------------------------------

describe("devil's-advocate flag crosses both agent entry points", () => {
  test("agent.invoke forwards devil: true to the handler", async () => {
    let captured: Record<string, unknown> | undefined;
    const handler = async (p: unknown): Promise<{ reply: string }> => {
      captured = p as Record<string, unknown>;
      return { reply: "ok" };
    };
    const ctx = makeCtx({ agentInvokeHandler: handler });
    const { session } = makeSession();
    await dispatchAgentInvoke(ctx, session, "c", { input: "ship it", devil: true });
    expect(captured?.["devil"]).toBe(true);
  });

  test("agent.invoke omits devil when absent or not literally true", async () => {
    // Parsed with `=== true`, matching how `stream` is read on the same dispatcher: a string
    // "false" or 0 from a hand-rolled client must not enable the mode.
    let captured: Record<string, unknown> | undefined;
    const handler = async (p: unknown): Promise<{ reply: string }> => {
      captured = p as Record<string, unknown>;
      return { reply: "ok" };
    };
    const ctx = makeCtx({ agentInvokeHandler: handler });
    const { session } = makeSession();
    await dispatchAgentInvoke(ctx, session, "c", { input: "x" });
    expect(captured?.["devil"]).toBeUndefined();
    await dispatchAgentInvoke(ctx, session, "c", { input: "x", devil: "false" });
    expect(captured?.["devil"]).toBeUndefined();
  });

  test("engine.askStream forwards devil: true to the handler", async () => {
    // The handler runs inside the dispatcher's detached async IIFE, so wait for the call
    // itself rather than for the dispatch return, which resolves before the run begins.
    let resolveCall: ((p: Record<string, unknown>) => void) | undefined;
    const called = new Promise<Record<string, unknown>>((res) => {
      resolveCall = res;
    });
    const handler = async (p: unknown): Promise<{ reply: string }> => {
      resolveCall?.(p as Record<string, unknown>);
      return { reply: "done" };
    };
    const ctx = makeCtx({ agentInvokeHandler: handler });
    const { session } = makeSession();
    await dispatchEngineAskStream(ctx, session, "c", { input: "ship it", devil: true });
    const captured = await called;
    expect(captured["devil"]).toBe(true);
  });

  test("engine.askStream omits devil when absent", async () => {
    let resolveCall: ((p: Record<string, unknown>) => void) | undefined;
    const called = new Promise<Record<string, unknown>>((res) => {
      resolveCall = res;
    });
    const handler = async (p: unknown): Promise<{ reply: string }> => {
      resolveCall?.(p as Record<string, unknown>);
      return { reply: "done" };
    };
    const ctx = makeCtx({ agentInvokeHandler: handler });
    const { session } = makeSession();
    await dispatchEngineAskStream(ctx, session, "c", { input: "x" });
    const captured = await called;
    expect(captured["devil"]).toBeUndefined();
  });
});
