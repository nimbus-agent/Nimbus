import { describe, expect, test } from "bun:test";
import type { ClientKind } from "./client-kind.ts";
import {
  CONNECTOR_WRITE_OFFER_BY_KIND,
  dispatchAgentInvoke,
  dispatchEngineAskStream,
  USER_MCP_OFFER_BY_KIND,
} from "./inline-handlers.ts";
import {
  makeCtx,
  makeSession,
  setupInlineHandlersTests,
} from "./testing/inline-handlers.test-helpers.ts";

setupInlineHandlersTests();

// ---------------------------------------------------------------------------
// User-MCP model access (I42, PR 2): owner-registered code is offered to the model ONLY on the
// local owner's turns. The decision is made HERE, once, from the live session's server-held
// `ClientKind` — and BOTH agent entry points must carry it, for the same reason `devil` is
// asserted on both above: `engine.askStream` is the desktop/editor path.
// ---------------------------------------------------------------------------

const EXPECTED_OFFER: Record<ClientKind, boolean> = {
  cli: true,
  ui: true,
  editor: true,
  unknown: true, // the plain CLI never declares a kind
  mcp: false,
  http: false,
  chatops: false,
  fleet: false,
  push: false,
};
const ALL_KINDS = Object.keys(EXPECTED_OFFER) as ClientKind[];

describe("USER_MCP_OFFER_BY_KIND — only the local owner's kinds are offered user-MCP tools", () => {
  test("maps every ClientKind to the expected decision", () => {
    // Compared as whole objects, so an extra or missing key fails too — not only a wrong value.
    expect({ ...USER_MCP_OFFER_BY_KIND }).toEqual(EXPECTED_OFFER);
  });

  test("every non-owner kind is false", () => {
    for (const kind of ["mcp", "http", "chatops", "fleet", "push"] as const) {
      expect(USER_MCP_OFFER_BY_KIND[kind]).toBe(false);
    }
  });
});

describe("offerUserMcpTools crosses both agent entry points from the session's kind", () => {
  for (const kind of ALL_KINDS) {
    test(`agent.invoke, kind ${kind} -> ${String(EXPECTED_OFFER[kind])}`, async () => {
      let captured: Record<string, unknown> | undefined;
      const handler = async (p: unknown): Promise<{ reply: string }> => {
        captured = p as Record<string, unknown>;
        return { reply: "ok" };
      };
      const ctx = makeCtx({ agentInvokeHandler: handler, clientKind: kind });
      const { session } = makeSession();
      await dispatchAgentInvoke(ctx, session, "c", { input: "x" });
      expect(captured?.["offerUserMcpTools"]).toBe(EXPECTED_OFFER[kind]);
    });

    test(`engine.askStream, kind ${kind} -> ${String(EXPECTED_OFFER[kind])}`, async () => {
      let resolveCall: ((p: Record<string, unknown>) => void) | undefined;
      const called = new Promise<Record<string, unknown>>((res) => {
        resolveCall = res;
      });
      const handler = async (p: unknown): Promise<{ reply: string }> => {
        resolveCall?.(p as Record<string, unknown>);
        return { reply: "done" };
      };
      const ctx = makeCtx({ agentInvokeHandler: handler, clientKind: kind });
      const { session } = makeSession();
      await dispatchEngineAskStream(ctx, session, "c", { input: "x" });
      const captured = await called;
      expect(captured["offerUserMcpTools"]).toBe(EXPECTED_OFFER[kind]);
    });
  }

  test("engine.askStream hands over the signal that cancelling the stream aborts", async () => {
    const called = Promise.withResolvers<AbortSignal | undefined>();
    const finish = Promise.withResolvers<void>();
    const ctx = makeCtx({
      agentInvokeHandler: async (p: unknown) => {
        called.resolve((p as { signal?: AbortSignal }).signal);
        await finish.promise;
        return { reply: "done" };
      },
      clientKind: "editor",
    });
    const { session } = makeSession();
    const { streamId } = await dispatchEngineAskStream(ctx, session, "c", { input: "x" });
    const signal = await called.promise;
    expect(signal?.aborted).toBe(false);
    ctx.streamRegistry.cancel(streamId);
    expect(signal?.aborted).toBe(true);
    finish.resolve();
  });

  test("the kind is looked up for THIS session's clientId, never a param the caller sends", async () => {
    const seen: string[] = [];
    let captured: Record<string, unknown> | undefined;
    const handler = async (p: unknown): Promise<{ reply: string }> => {
      captured = p as Record<string, unknown>;
      return { reply: "ok" };
    };
    const ctx = makeCtx({ agentInvokeHandler: handler });
    ctx.getClientKind = (cid: string): ClientKind => {
      seen.push(cid);
      return "mcp";
    };
    const { session } = makeSession();
    await dispatchAgentInvoke(ctx, session, "client-42", {
      input: "x",
      offerUserMcpTools: true,
    });
    expect(seen).toEqual(["client-42"]);
    expect(captured?.["offerUserMcpTools"]).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The model's connector-write door (Phase 9.7): offered ONLY to `cli` and `ui` — stricter than
// user-MCP, `unknown` is false. The kind is self-reported; the owner's HITL prompt guards every call.
// ---------------------------------------------------------------------------

const EXPECTED_WRITE_OFFER: Record<ClientKind, boolean> = {
  cli: true,
  ui: true,
  editor: false,
  unknown: false,
  mcp: false,
  http: false,
  chatops: false,
  fleet: false,
  push: false,
};

describe("CONNECTOR_WRITE_OFFER_BY_KIND — only cli and ui", () => {
  test("maps every ClientKind to the expected decision (whole object)", () => {
    expect({ ...CONNECTOR_WRITE_OFFER_BY_KIND }).toEqual(EXPECTED_WRITE_OFFER);
  });

  test("an undeclared (unknown) client is not offered the door", () => {
    expect(CONNECTOR_WRITE_OFFER_BY_KIND.unknown).toBe(false);
  });

  test("the user-MCP map is unchanged by it (unknown stays true there)", () => {
    expect({ ...USER_MCP_OFFER_BY_KIND }).toEqual(EXPECTED_OFFER);
  });
});

describe("offerConnectorWriteTools crosses both agent entry points from the session's kind", () => {
  for (const kind of Object.keys(EXPECTED_WRITE_OFFER) as ClientKind[]) {
    test(`agent.invoke, kind ${kind} -> ${String(EXPECTED_WRITE_OFFER[kind])}`, async () => {
      let captured: Record<string, unknown> | undefined;
      const handler = async (p: unknown): Promise<{ reply: string }> => {
        captured = p as Record<string, unknown>;
        return { reply: "ok" };
      };
      const ctx = makeCtx({ agentInvokeHandler: handler, clientKind: kind });
      const { session } = makeSession();
      await dispatchAgentInvoke(ctx, session, "c", { input: "x", offerConnectorWriteTools: true });
      expect(captured?.["offerConnectorWriteTools"]).toBe(EXPECTED_WRITE_OFFER[kind]);
    });

    test(`engine.askStream, kind ${kind} -> ${String(EXPECTED_WRITE_OFFER[kind])}`, async () => {
      let resolveCall: ((p: Record<string, unknown>) => void) | undefined;
      const called = new Promise<Record<string, unknown>>((res) => {
        resolveCall = res;
      });
      const handler = async (p: unknown): Promise<{ reply: string }> => {
        resolveCall?.(p as Record<string, unknown>);
        return { reply: "done" };
      };
      const ctx = makeCtx({ agentInvokeHandler: handler, clientKind: kind });
      const { session } = makeSession();
      await dispatchEngineAskStream(ctx, session, "c", { input: "x" });
      const captured = await called;
      expect(captured["offerConnectorWriteTools"]).toBe(EXPECTED_WRITE_OFFER[kind]);
    });
  }
});
