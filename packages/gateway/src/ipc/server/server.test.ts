import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";

import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { IPCServer } from "../types.ts";
import { createIpcServer } from "./server.ts";
import { exchangeFirstNdjsonLine, setupDispatchServer } from "./testing/server.test-helpers.ts";

function makeMinimalServer() {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);

  const broadcastCalls: Array<{ method: string; params: Record<string, unknown> }> = [];

  const server = createIpcServer({
    listenPath: "/tmp/nimbus-server-test.sock",
    vault: createMockVault(),
    version: "0.0.0-test",
    localIndex: new LocalIndex(db),
    onClientConnected: () => {},
  });

  return { server, broadcastCalls, db };
}

describe("createIpcServer", () => {
  test("broadcast does not throw when no clients are connected", () => {
    const { server } = makeMinimalServer();
    expect(() => server.broadcast("test.event", { foo: "bar" })).not.toThrow();
  });

  test("setAgentInvokeHandler replaces the handler without throwing", () => {
    const { server } = makeMinimalServer();
    const handler = async (_ctx: unknown) => ({ reply: "ok" });
    expect(() => server.setAgentInvokeHandler(handler)).not.toThrow();
    expect(() => server.setAgentInvokeHandler(undefined)).not.toThrow();
  });

  test("setWorkflowRunHandler replaces the handler without throwing", () => {
    const { server } = makeMinimalServer();
    const handler = async (_ctx: unknown) => ({ ok: true });
    expect(() => server.setWorkflowRunHandler(handler as never)).not.toThrow();
    expect(() => server.setWorkflowRunHandler(undefined)).not.toThrow();
  });

  test("setUpdater attaches the updater reference without throwing", () => {
    const { server } = makeMinimalServer();
    const fakeUpdater = {} as never;
    expect(() => server.setUpdater(fakeUpdater)).not.toThrow();
  });

  test("voiceService.onMicrophoneStateChange is wired via broadcastNotification", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);

    let storedCallback: ((e: { active: boolean; source: string }) => void) | undefined;
    const fakeVoiceService = {
      set onMicrophoneStateChange(cb:
        | ((e: { active: boolean; source: string }) => void)
        | undefined,) {
        storedCallback = cb;
      },
    };

    createIpcServer({
      listenPath: "/tmp/nimbus-server-voice-test.sock",
      vault: createMockVault(),
      version: "0.0.0-test",
      voiceService: fakeVoiceService as never,
    });

    expect(typeof storedCallback).toBe("function");
    expect(() => storedCallback?.({ active: true, source: "microphone" })).not.toThrow();
  });
});

describe("createIpcServer — listener startup/shutdown (POSIX unix-socket arm)", () => {
  let tmpDir: string;
  let socketPath: string;

  beforeEach(() => {
    if (platform() === "win32") return;
    tmpDir = mkdtempSync(join(tmpdir(), "nimbus-srv-"));
    socketPath = join(tmpDir, "g.sock");
  });

  afterEach(() => {
    if (platform() === "win32") return;
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  });

  test.skipIf(platform() === "win32")(
    "start() binds a unix socket at listenPath; stop() unlinks it",
    async () => {
      const server = createIpcServer({
        listenPath: socketPath,
        vault: createMockVault(),
        version: "0.0.0-test",
      });
      await server.start();
      expect(existsSync(socketPath)).toBe(true);
      await server.stop();
      expect(existsSync(socketPath)).toBe(false);
    },
  );

  test.skipIf(platform() === "win32")(
    "start() removes a stale socket file at listenPath before bind",
    async () => {
      writeFileSync(socketPath, "stale");
      expect(existsSync(socketPath)).toBe(true);

      const server = createIpcServer({
        listenPath: socketPath,
        vault: createMockVault(),
        version: "0.0.0-test",
      });
      await server.start();
      expect(existsSync(socketPath)).toBe(true);
      await server.stop();
      expect(existsSync(socketPath)).toBe(false);
    },
  );

  test.skipIf(platform() === "win32")(
    "stop() is idempotent (a second call after cleanup is a no-op)",
    async () => {
      const server = createIpcServer({
        listenPath: socketPath,
        vault: createMockVault(),
        version: "0.0.0-test",
      });
      await server.start();
      await server.stop();
      await expect(server.stop()).resolves.toBeUndefined();
    },
  );
});

/**
 * Like `exchangeFirstNdjsonLine`, but keeps one connection open across several requests and
 * resolves once `expectedCount` NDJSON lines have come back — for arms (e.g. `session.declareKind`
 * immutability) that can only be proven by two requests sharing the same connection/clientId.
 */
async function exchangeNdjsonLines(
  listenPath: string,
  linesToWrite: string[],
  expectedCount: number,
): Promise<string[]> {
  if (platform() === "win32") {
    return await new Promise<string[]>((resolve, reject) => {
      let buf = "";
      const collected: string[] = [];
      const sock = net.createConnection(listenPath);
      sock.on("connect", () => {
        for (const l of linesToWrite) sock.write(l);
      });
      sock.on("data", (b: Buffer) => {
        buf += b.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          collected.push(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          nl = buf.indexOf("\n");
        }
        if (collected.length >= expectedCount) {
          resolve(collected);
          sock.end();
        }
      });
      sock.on("error", reject);
    });
  }

  return await new Promise<string[]>((resolve, reject) => {
    let buf = "";
    const collected: string[] = [];
    Bun.connect({
      unix: listenPath,
      socket: {
        open(socket) {
          for (const l of linesToWrite) socket.write(l);
        },
        data(socket, chunk: Uint8Array) {
          buf += new TextDecoder().decode(chunk);
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            collected.push(buf.slice(0, nl));
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
          }
          if (collected.length >= expectedCount) {
            resolve(collected);
            socket.end();
          }
        },
        error() {
          reject(new Error("socket error"));
        },
      },
    }).catch(reject);
  });
}

describe("createIpcServer — RPC dispatch arms", () => {
  const suite = setupDispatchServer();

  // ── BRDA line=63 block=1 branch=0 ──────────────────────────────────────────
  // ConsentCoordinatorImpl getWriter lambda: session found → returns the write fn.
  // Triggered by requestConsent() for a connected client.
  test.skipIf(platform() === "win32")(
    "consentImpl getWriter finds a connected session and delivers the consent notification",
    async () => {
      let capturedClientId: string | undefined;
      suite.server = createIpcServer({
        listenPath: suite.listenPath,
        vault: createMockVault(),
        version: "0.0.0-test",
        onClientConnected: (id) => {
          capturedClientId = id;
        },
      });
      await suite.server.start();

      // Use a helper that keeps the connection open and collects all lines.
      const notifLines = await new Promise<string[]>((resolve, reject) => {
        const collected: string[] = [];
        let buf = "";
        Bun.connect({
          unix: suite.listenPath,
          socket: {
            open(_socket) {
              // Connection is now live; capturedClientId is set by onClientConnected.
            },
            data(_socket, chunk: Uint8Array) {
              buf += new TextDecoder().decode(chunk);
              const parts = buf.split("\n");
              buf = parts[parts.length - 1] ?? "";
              for (let i = 0; i < parts.length - 1; i++) {
                const l = parts[i];
                if (l !== undefined && l.trim() !== "") collected.push(l);
              }
              if (collected.length >= 1) {
                resolve(collected);
              }
            },
            error(_socket, err) {
              reject(err);
            },
          },
        }).catch(reject);

        // Give the open() callback time to fire, then request consent.
        setTimeout(() => {
          if (capturedClientId === undefined) {
            reject(new Error("onClientConnected was not called"));
            return;
          }
          (suite.server as IPCServer).consent
            .requestConsent(capturedClientId, {
              requestId: "req-consent-1",
              prompt: "Allow action?",
            })
            .catch(() => {
              /* consent promise rejection is expected when connection closes */
            });
        }, 50);
      });

      // We should have received the consent.request notification.
      const parsed = JSON.parse(notifLines[0] ?? "{}") as {
        method?: string;
        params?: { requestId?: string };
      };
      expect(parsed.method).toBe("consent.request");
      expect(parsed.params?.requestId).toBe("req-consent-1");
    },
  );

  // Task 2 (S1 agents-as-MCP-tools) wiring: session.declareKind through the real dispatchMethod,
  // not the bare ClientKindStore unit (see client-kind.test.ts for that).
  test("session.declareKind through dispatchMethod returns the recorded kind", async () => {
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
        id: 40,
        method: "session.declareKind",
        params: { kind: "mcp" },
      })}\n`,
    );
    const res = JSON.parse(line) as { result?: { kind?: string } };
    expect(res.result?.kind).toBe("mcp");
  });

  test("an unrecognised kind through session.declareKind resolves to unknown", async () => {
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
        id: 41,
        method: "session.declareKind",
        params: { kind: "totally-made-up" },
      })}\n`,
    );
    const res = JSON.parse(line) as { result?: { kind?: string } };
    expect(res.result?.kind).toBe("unknown");
  });

  test("session.declareKind is immutable across two calls on the same connection", async () => {
    suite.server = createIpcServer({
      listenPath: suite.listenPath,
      vault: createMockVault(),
      version: "0.0.0-test",
    });
    await suite.server.start();

    const lines = await exchangeNdjsonLines(
      suite.listenPath,
      [
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 42,
          method: "session.declareKind",
          params: { kind: "cli" },
        })}\n`,
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 43,
          method: "session.declareKind",
          params: { kind: "mcp" },
        })}\n`,
      ],
      2,
    );
    const first = JSON.parse(lines[0] ?? "{}") as { result?: { kind?: string } };
    const second = JSON.parse(lines[1] ?? "{}") as { result?: { kind?: string } };
    expect(first.result?.kind).toBe("cli");
    // First declaration wins: the second call on the same connection is a no-op that returns
    // the ORIGINAL kind, not the one it asked for.
    expect(second.result?.kind).toBe("cli");
  });
});
