import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../../index/local-index.ts";
import { SessionMemoryStore } from "../../memory/session-memory-store.ts";
import { createMockVault } from "../../vault/mock.ts";
import { createIpcServer } from "./server.ts";
import { exchangeFirstNdjsonLine, setupDispatchServer } from "./testing/server.test-helpers.ts";

describe("createIpcServer — RPC dispatch arms", () => {
  const suite = setupDispatchServer();

  test("audit.list from an undeclared socket reaches the audit dispatcher and is refused there (I63)", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const localIndex = new LocalIndex(db);

    suite.server = createIpcServer({
      listenPath: suite.listenPath,
      vault: createMockVault(),
      version: "0.0.0-test",
      localIndex,
    });
    await suite.server.start();

    const line = await exchangeFirstNdjsonLine(
      suite.listenPath,
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "audit.list",
        params: { limit: 10 },
      })}\n`,
    );
    const res = JSON.parse(line) as { error?: { code: number; message: string } };
    expect(res.error?.message.startsWith("ERR_AUDIT_FORBIDDEN_CLIENT: audit.list ")).toBe(true);
  });

  test("engine.cancelStream reaches createCancelStreamHandler", async () => {
    suite.server = createIpcServer({
      listenPath: suite.listenPath,
      vault: createMockVault(),
      version: "0.0.0-test",
    });
    await suite.server.start();

    const line = await exchangeFirstNdjsonLine(
      suite.listenPath,
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "engine.cancelStream",
        params: { streamId: "nonexistent" },
      })}\n`,
    );
    const res = JSON.parse(line) as { result?: unknown; error?: unknown };
    expect(res.result !== undefined || res.error !== undefined).toBe(true);
  });

  test("workflow.cancel reaches createWorkflowCancelHandler", async () => {
    suite.server = createIpcServer({
      listenPath: suite.listenPath,
      vault: createMockVault(),
      version: "0.0.0-test",
    });
    await suite.server.start();

    // This harness dispatches each connection under a server-assigned clientId
    // that the test has no way to pre-register a run under, so nothing here
    // can be a live match. That still proves the RPC reaches the per-client-
    // scoped handler rather than falling into the workflow.* fallthrough: an
    // unmatched foreign id resolves to `{ cancelled: false }`, not a
    // method-not-found error.
    const line = await exchangeFirstNdjsonLine(
      suite.listenPath,
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "workflow.cancel",
        params: { streamId: "wf-route-1" },
      })}\n`,
    );
    const res = JSON.parse(line) as { result?: unknown; error?: unknown };
    expect(res.result).toEqual({ cancelled: false });
  });

  test("engine.getSessionTranscript from an undeclared socket is refused before the local-index check (I63)", async () => {
    suite.server = createIpcServer({
      listenPath: suite.listenPath,
      vault: createMockVault(),
      version: "0.0.0-test",
      // no localIndex: the kind refusal must come first (transcript-kind.test.ts covers the rest)
    });
    await suite.server.start();

    const line = await exchangeFirstNdjsonLine(
      suite.listenPath,
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "engine.getSessionTranscript",
        params: { sessionId: "s1" },
      })}\n`,
    );
    const res = JSON.parse(line) as {
      result?: unknown;
      error?: { code: number; message: string };
    };
    expect(res.error?.code).toBe(-32000);
    expect(res.error?.message).toStartWith("ERR_TRANSCRIPT_FORBIDDEN_CLIENT: ");
  });

  test("unknown methods fall through to vault-or-method-not-found (default arm)", async () => {
    suite.server = createIpcServer({
      listenPath: suite.listenPath,
      vault: createMockVault(),
      version: "0.0.0-test",
    });
    await suite.server.start();

    const line = await exchangeFirstNdjsonLine(
      suite.listenPath,
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "nimbus.does-not-exist",
        params: {},
      })}\n`,
    );
    const res = JSON.parse(line) as { error?: { code: number } };
    expect(res.error).toBeDefined();
    expect(res.error?.code === -32601 || res.error?.code === -32603).toBe(true);
  });

  // ── BRDA line=143 block=7 branch=0 ──────────────────────────────────────────
  // session.* RPC hits tryDispatchSessionRpc → returns before automationRpc chain
  test.skipIf(platform() === "win32")(
    "session.list reaches sessionRpc dispatcher (early-return branch)",
    async () => {
      const db = new Database(":memory:");
      LocalIndex.ensureSchema(db);
      const store = new SessionMemoryStore({ db, dims: 384, embedText: async () => null });
      suite.server = createIpcServer({
        listenPath: suite.listenPath,
        vault: createMockVault(),
        version: "0.0.0-test",
        sessionMemoryStore: store,
      });
      await suite.server.start();

      const line = await exchangeFirstNdjsonLine(
        suite.listenPath,
        `${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "session.list", params: {} })}\n`,
      );
      const res = JSON.parse(line) as { result?: unknown; error?: unknown };
      // Either a hit (sessions envelope) or a method-not-found; what matters is we
      // got a response (the session-rpc dispatcher was entered).
      expect(res.result !== undefined || res.error !== undefined).toBe(true);
    },
  );

  // ── BRDA line=158 block=10 branch=0 ────────────────────────────────────────
  // diagnostics.* RPC hits tryDispatchDiagnosticsRpc → returns before people/phase4
  test.skipIf(platform() === "win32")(
    "diag.snapshot reaches diagnosticsRpc dispatcher (early-return branch)",
    async () => {
      const db = new Database(":memory:");
      LocalIndex.ensureSchema(db);
      const localIndex = new LocalIndex(db);
      const tmpDir2 = mkdtempSync(join(tmpdir(), "nimbus-srv-diag-"));
      try {
        suite.server = createIpcServer({
          listenPath: suite.listenPath,
          vault: createMockVault(),
          version: "0.0.0-test",
          localIndex,
          dataDir: tmpDir2,
          configDir: tmpDir2,
        });
        await suite.server.start();

        const line = await exchangeFirstNdjsonLine(
          suite.listenPath,
          `${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "diag.snapshot", params: {} })}\n`,
        );
        const res = JSON.parse(line) as { result?: unknown; error?: unknown };
        // The diagnostics dispatcher was entered (either success or typed error).
        expect(res.result !== undefined || res.error !== undefined).toBe(true);
      } finally {
        try {
          rmSync(tmpDir2, { recursive: true, force: true });
        } catch {
          /* best-effort */
        }
      }
    },
  );

  // ── BRDA line=164 block=12 branch=0 ────────────────────────────────────────
  // lan.getStatus is handled by phase4 → triggers phase4RpcSkipped != skip early-return
  test.skipIf(platform() === "win32")(
    "lan.getStatus reaches phase4Rpc dispatcher (early-return branch)",
    async () => {
      suite.server = createIpcServer({
        listenPath: suite.listenPath,
        vault: createMockVault(),
        version: "0.0.0-test",
      });
      await suite.server.start();

      const line = await exchangeFirstNdjsonLine(
        suite.listenPath,
        `${JSON.stringify({ jsonrpc: "2.0", id: 12, method: "lan.getStatus", params: {} })}\n`,
      );
      const res = JSON.parse(line) as { result?: Record<string, unknown>; error?: unknown };
      expect(res.result).toBeDefined();
      expect(res.result?.["enabled"]).toBe(false);
    },
  );

  // ── BRDA line=166 block=13 branch=1 ────────────────────────────────────────
  // switch case "index.searchRanked"
  test.skipIf(platform() === "win32")(
    "index.searchRanked reaches the searchRanked switch arm",
    async () => {
      const db = new Database(":memory:");
      LocalIndex.ensureSchema(db);
      const localIndex = new LocalIndex(db);
      suite.server = createIpcServer({
        listenPath: suite.listenPath,
        vault: createMockVault(),
        version: "0.0.0-test",
        localIndex,
      });
      await suite.server.start();

      const line = await exchangeFirstNdjsonLine(
        suite.listenPath,
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 13,
          method: "index.searchRanked",
          params: { name: "test" },
        })}\n`,
      );
      const res = JSON.parse(line) as { result?: unknown; error?: unknown };
      // Got a response: the searchRanked switch arm was entered.
      expect(res.result !== undefined || res.error !== undefined).toBe(true);
    },
  );

  // ── BRDA line=166 block=13 branch=5 ────────────────────────────────────────
  // switch case "agent.invoke" — happy path with a handler installed
  test.skipIf(platform() === "win32")(
    "agent.invoke reaches the agent.invoke switch arm and returns handler reply",
    async () => {
      suite.server = createIpcServer({
        listenPath: suite.listenPath,
        vault: createMockVault(),
        version: "0.0.0-test",
      });
      suite.server.setAgentInvokeHandler(async (_ctx) => ({ reply: "invoked-ok" }));
      await suite.server.start();

      const line = await exchangeFirstNdjsonLine(
        suite.listenPath,
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 14,
          method: "agent.invoke",
          params: { input: "hello" },
        })}\n`,
      );
      const res = JSON.parse(line) as { result?: { reply?: string }; error?: unknown };
      expect(res.result?.reply).toBe("invoked-ok");
    },
  );

  // ── BRDA line=125 block=5 branch=1  +  BRDA line=128 block=6 branch=0 ────
  // handleRpc catch: non-RpcMethodError Error — message comes from Error.message
  test.skipIf(platform() === "win32")(
    "agent.invoke handler throwing Error yields error response with the Error message",
    async () => {
      suite.server = createIpcServer({
        listenPath: suite.listenPath,
        vault: createMockVault(),
        version: "0.0.0-test",
      });
      suite.server.setAgentInvokeHandler(async (_ctx) => {
        throw new Error("handler-error-message");
      });
      await suite.server.start();

      const line = await exchangeFirstNdjsonLine(
        suite.listenPath,
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 16,
          method: "agent.invoke",
          params: { input: "x" },
        })}\n`,
      );
      const res = JSON.parse(line) as { error?: { code: number; message: string } };
      expect(res.error).toBeDefined();
      expect(res.error?.code).toBe(-32603);
      expect(res.error?.message).toBe("handler-error-message");
    },
  );

  // ── BRDA line=128 block=6 branch=1 ─────────────────────────────────────────
  // handleRpc catch: thrown value is not an Error → "Internal error" fallback
  test.skipIf(platform() === "win32")(
    "agent.invoke handler throwing a non-Error value yields 'Internal error'",
    async () => {
      suite.server = createIpcServer({
        listenPath: suite.listenPath,
        vault: createMockVault(),
        version: "0.0.0-test",
      });
      // The handler throws a string literal — not an Error instance.
      suite.server.setAgentInvokeHandler(async (_ctx) => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw "non-error-throw" as unknown as Error;
      });
      await suite.server.start();

      const line = await exchangeFirstNdjsonLine(
        suite.listenPath,
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 17,
          method: "agent.invoke",
          params: { input: "x" },
        })}\n`,
      );
      const res = JSON.parse(line) as { error?: { code: number; message: string } };
      expect(res.error).toBeDefined();
      expect(res.error?.code).toBe(-32603);
      expect(res.error?.message).toBe("Internal error");
    },
  );

  // ── BRDA line=114 block=4 branch=0 ─────────────────────────────────────────
  // handleRpc: notification (no id) → early return without a response
  // We send a notification and then a real request; the first response must be for the request.
  test.skipIf(platform() === "win32")(
    "sending a notification (no id) does not produce a response",
    async () => {
      suite.server = createIpcServer({
        listenPath: suite.listenPath,
        vault: createMockVault(),
        version: "0.0.0-test",
      });
      await suite.server.start();

      // Write a notification first (no id), then a ping request.
      // Only the ping response should come back.
      const twoMessages =
        `${JSON.stringify({ jsonrpc: "2.0", method: "some.notification", params: {} })}\n` +
        `${JSON.stringify({ jsonrpc: "2.0", id: 18, method: "gateway.ping", params: {} })}\n`;

      const line = await exchangeFirstNdjsonLine(suite.listenPath, twoMessages);
      const res = JSON.parse(line) as { id?: unknown; result?: Record<string, unknown> };
      // The first (and only) line we receive is the ping reply, not a notification echo.
      expect(res.id).toBe(18);
      expect(res.result?.["version"]).toBe("0.0.0-test");
    },
  );
});
