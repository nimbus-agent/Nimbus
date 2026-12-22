import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import { provenRpcOverSocket } from "../testing/prove-connection.test-helpers.ts";
import { ClientKindStore } from "./client-kind.ts";
import { createIpcServer } from "./server.ts";
import { exchangeFirstNdjsonLine, setupDispatchServer } from "./testing/server.test-helpers.ts";

describe("createIpcServer — RPC dispatch arms", () => {
  const suite = setupDispatchServer();

  // I41 clause 6: demo-rooted gateway refuses writes outside the read allow-list
  test.skipIf(platform() === "win32")(
    "a demo-rooted gateway refuses connector.auth with ERR_DEMO_FORBIDDEN",
    async () => {
      suite.server = createIpcServer({
        listenPath: suite.listenPath,
        vault: createMockVault(),
        version: "0.0.0-test",
        demo: true,
      });
      await suite.server.start();

      const line = await exchangeFirstNdjsonLine(
        suite.listenPath,
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 43,
          method: "connector.auth",
          params: {},
        })}\n`,
      );
      const res = JSON.parse(line) as { error?: { code: number; message: string } };
      expect(res.error).toBeDefined();
      expect(res.error?.code).toBe(-32000);
      expect(res.error?.message).toContain("ERR_DEMO_FORBIDDEN");
    },
  );

  test.skipIf(platform() === "win32")(
    "a non-demo gateway does NOT refuse connector.auth with ERR_DEMO_FORBIDDEN",
    async () => {
      const dataDir = join(dirname(suite.listenPath), "data"); // inside the socket's own temp dir
      suite.server = createIpcServer({
        listenPath: suite.listenPath,
        vault: createMockVault(),
        version: "0.0.0-test",
        demo: false,
        dataDir,
      });
      await suite.server.start();

      // Proven first (I62), so the call reaches connector.auth's own parameter check.
      const line = await provenRpcOverSocket(suite.listenPath, dataDir, "connector.auth");
      const res = JSON.parse(line) as { error?: { code: number; message: string } };
      // connector.auth fails for another reason (missing params), but NOT with ERR_DEMO_FORBIDDEN
      expect(res.error?.message).not.toContain("ERR_DEMO_FORBIDDEN");
      expect(res.error?.message).not.toContain("ERR_CHANNEL_UNPROVEN");
    },
  );

  // I41 clause (5): `demo.*` is claimed ONLY by a demo-rooted gateway. This is the routing proof
  // the unit tests over `dispatchDemoRpc`/`tryDispatchDemoRpc` cannot give — those call the
  // (sub-)dispatcher directly and so are blind to whether it is actually reachable via the real
  // dispatch chain (see `ipc-method-needs-routing-not-just-a-handler` in project memory: 60 green
  // unit tests, `Method not found` live).
  test("a demo-rooted gateway answers demo.seed with the seeded corpus counts", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const localIndex = new LocalIndex(db);
    const demoRoot = mkdtempSync(join(tmpdir(), "nimbus-srv-demo-"));
    const configDir = join(demoRoot, "config");
    const dataDir = join(demoRoot, "data");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    try {
      suite.server = createIpcServer({
        listenPath: suite.listenPath,
        vault: createMockVault(),
        version: "0.0.0-test",
        demo: true,
        localIndex,
        configDir,
        dataDir,
      });
      await suite.server.start();

      const line = await exchangeFirstNdjsonLine(
        suite.listenPath,
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 50,
          method: "demo.seed",
          params: {},
        })}\n`,
      );
      const res = JSON.parse(line) as {
        result?: { counts?: { people?: number } };
        error?: unknown;
      };
      expect(res.error).toBeUndefined();
      expect(res.result?.counts?.people).toBe(8);
    } finally {
      try {
        rmSync(demoRoot, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
  });

  test("a non-demo gateway answers demo.seed with -32601 Method not found", async () => {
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
        id: 51,
        method: "demo.seed",
        params: {},
      })}\n`,
    );
    const res = JSON.parse(line) as { error?: { code: number; message: string } };
    expect(res.error?.code).toBe(-32601);
  });

  // Proves the wiring, not the class: `client-kind.test.ts` already proves ClientKindStore.forget()
  // clears an entry when called directly. This test proves the production callsite — attachSession's
  // real disconnect callback in server.ts — actually calls it when a live connection closes. A test
  // that called `store.forget()` itself would keep passing even if that callsite were deleted; this
  // one can't, because it never touches the store's mutators — only `declare` (via the wire) to seed
  // state and `get` (a pure read) to observe it. `clientKinds` is injected via `CreateIpcServerOptions`
  // (DI, not `mock.module`) so the test holds the exact same instance the real disconnect path forgets.
  test("clientKinds.forget fires from the real disconnect callback when a connection closes", async () => {
    const clientKinds = new ClientKindStore();
    let capturedClientId: string | undefined;
    suite.server = createIpcServer({
      listenPath: suite.listenPath,
      vault: createMockVault(),
      version: "0.0.0-test",
      clientKinds,
      onClientConnected: (id) => {
        capturedClientId = id;
      },
    });
    await suite.server.start();

    const line = await exchangeFirstNdjsonLine(
      suite.listenPath,
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 44,
        method: "session.declareKind",
        params: { kind: "mcp" },
      })}\n`,
    );
    const res = JSON.parse(line) as { result?: { kind?: string } };
    expect(res.result?.kind).toBe("mcp");
    expect(capturedClientId).toBeDefined();
    const cid = capturedClientId as string;
    expect(clientKinds.get(cid)).toBe("mcp");

    // exchangeFirstNdjsonLine already ends the socket once the response arrives; the server-side
    // close is async, so poll (bounded) rather than assert immediately.
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && clientKinds.get(cid) !== "unknown") {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(clientKinds.get(cid)).toBe("unknown");
  });
});
