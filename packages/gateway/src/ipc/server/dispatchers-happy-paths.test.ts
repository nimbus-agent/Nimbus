import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskExplainRecorder } from "../../engine/ask-explain-recorder.ts";
import { InMemoryDiscoveryProvider } from "../../federation/discovery.ts";
import { PeerPairing } from "../../federation/peer-pairing.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import { ConsentCoordinatorImpl } from "../consent.ts";
import { createStreamRegistry } from "../engine-ask-stream.ts";
import { diagnosticsRpcSkipped, phase4RpcSkipped, type ServerCtx } from "./context.ts";
import {
  tryDispatchAgentsRpc,
  tryDispatchAuditRpc,
  tryDispatchDiagnosticsRpc,
  tryDispatchFederationRpc,
  tryDispatchVoiceRpc,
} from "./dispatchers.ts";
import { RpcMethodError } from "./rpc-error.ts";

let tmpDir: string;
let openDbs: Database[] = [];

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "nimbus-disp-hp-"));
});

afterEach(() => {
  for (const db of openDbs) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
  openDbs = [];
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function makeCtx(overrides: Partial<ServerCtx["options"]> = {}): ServerCtx {
  return {
    options: {
      listenPath: "",
      vault: createMockVault(),
      version: "test",
      ...overrides,
    },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: () => {},
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: () => "unknown",
  };
}

function trackDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  openDbs.push(db);
  return db;
}

describe("assertDiagnosticsRpcAccess fall-through (the `return;` after each guard)", () => {
  test("config.* with configDir present falls through to dispatch", async () => {
    const ctx = makeCtx({ configDir: tmpDir });
    // The handler itself may report a typed error; what's under test is that the access guard
    // fell THROUGH rather than returning the `skipped` sentinel.
    const outcome = await tryDispatchDiagnosticsRpc(ctx, "config.validate", null).catch(
      (e: unknown) => e,
    );
    expect(outcome).not.toBe(diagnosticsRpcSkipped);
  });

  test("telemetry.setEnabled needs only dataDir, and an unknown telemetry method is skipped", async () => {
    const ctx = makeCtx({ dataDir: tmpDir });
    const off = await tryDispatchDiagnosticsRpc(ctx, "telemetry.setEnabled", { enabled: false });
    expect(off).toEqual({ enabled: false });
    expect(await tryDispatchDiagnosticsRpc(ctx, "telemetry.show", {})).toBe(diagnosticsRpcSkipped);
  });

  test("telemetry.preview with both dataDir AND localIndex falls through", async () => {
    const db = trackDb();
    const localIndex = new LocalIndex(db);
    const ctx = makeCtx({ dataDir: tmpDir, localIndex });
    // Same shape as the sibling cases above: the handler may report a typed error, and what
    // is under test is that the access guard fell THROUGH rather than returning the `skipped`
    // sentinel. Swallowing the rejection without asserting made this test pass even if the
    // guard had started skipping — which is the whole behaviour it exists to pin.
    const outcome = await tryDispatchDiagnosticsRpc(ctx, "telemetry.preview", {}).catch(
      (e: unknown) => e,
    );
    expect(outcome).not.toBe(diagnosticsRpcSkipped);
  });

  test("ask.explainLast falls through with NO localIndex/dataDir at all", async () => {
    // The regression this guards: a handler added to diagnostics-rpc.ts without a matching
    // routing entry in tryDispatchDiagnosticsRpc's wantsConfig/wantsTelemetry/wantsDiagnostics
    // guard compiles, unit-tests green against dispatchDiagnosticsRpc directly, and returns
    // "Method not found" over a real socket. Calling the ROUTING function (not the sub-dispatcher)
    // with NEITHER localIndex NOR dataDir set is what proves the route exists independently of
    // assertDiagnosticsRpcAccess's other branches, which ask.explainLast must not inherit.
    const ctx = makeCtx({ askExplainRecorder: new AskExplainRecorder() });
    const outcome = await tryDispatchDiagnosticsRpc(ctx, "ask.explainLast", null);
    expect(outcome).not.toBe(diagnosticsRpcSkipped);
    expect(outcome).toEqual({ record: null, reason: "no_ask_since_start" });
  });
});

describe("tryDispatchVoiceRpc — body coverage with stub voiceService", () => {
  type Stub = Required<ServerCtx["options"]>["voiceService"];

  function makeStub(throws: boolean): Stub {
    return {
      async getStatus(): Promise<unknown> {
        if (throws) {
          throw new Error("stub failure");
        }
        return { mode: "idle" };
      },
    } as unknown as Stub;
  }

  test("delegates to dispatchVoiceRpc happy path", async () => {
    const ctx = makeCtx({ voiceService: makeStub(false) });
    expect(await tryDispatchVoiceRpc(ctx, "voice.getStatus", {})).toEqual({ mode: "idle" });
  });

  test.each([
    ["a bad parameter", "voice.transcribe", -32602],
    ["an unknown method", "voice.nonexistent", -32601],
  ])("%s is answered with its own code", async (_label, method, rpcCode) => {
    const ctx = makeCtx({ voiceService: makeStub(true) });
    const refused = await tryDispatchVoiceRpc(ctx, method, {}).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RpcMethodError);
    expect(refused).toMatchObject({ rpcCode });
  });
});

describe("tryDispatchAgentsRpc — body coverage with localIndex", () => {
  test("an unknown agents.* method is answered with -32601, with and without a config folder", async () => {
    const localIndex = new LocalIndex(trackDb());
    for (const ctx of [makeCtx({ localIndex }), makeCtx({ localIndex, configDir: tmpDir })]) {
      const refused = await tryDispatchAgentsRpc(ctx, "agents.bogus", {}, "test-client").catch(
        (e: unknown) => e,
      );
      expect(refused).toBeInstanceOf(RpcMethodError);
      expect(refused).toMatchObject({ rpcCode: -32601 });
    }
  });
});

function fedCtx(): ServerCtx {
  const db = trackDb();
  const localIndex = new LocalIndex(db);
  return makeCtx({
    localIndex,
    federationDiscovery: new InMemoryDiscoveryProvider([
      { instanceName: "peer-x", host: "peer-x.test", port: 7475 },
    ]),
    federationPairing: new PeerPairing(localIndex),
  });
}

describe("tryDispatchFederationRpc — body coverage with wired providers", () => {
  test("federation.discover hits and returns the provider's peers (covers the hit path)", async () => {
    const out = await tryDispatchFederationRpc(fedCtx(), "federation.discover", {}, "c");
    expect((out as { peers: unknown[] }).peers).toHaveLength(1);
  });

  test("invalid params remap FederationRpcError → RpcMethodError (covers the catch)", async () => {
    const refused = await tryDispatchFederationRpc(fedCtx(), "team.auditMerged", {}, "c").catch(
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(RpcMethodError);
    expect(refused).toMatchObject({ rpcCode: -32602 });
  });

  test("unknown federation.* method returns phase4RpcSkipped (covers the final miss return)", async () => {
    const out = await tryDispatchFederationRpc(fedCtx(), "federation.bogus", {}, "c");
    expect(out).toBe(phase4RpcSkipped);
  });
});

describe("tryDispatchAuditRpc — body coverage", () => {
  test("audit.exportAll with localIndex routes through dispatchAuditRpc", async () => {
    const db = trackDb();
    const localIndex = new LocalIndex(db);
    // An owner read: audit.exportAll is gated to owner kinds (I63).
    const ctx: ServerCtx = { ...makeCtx({ localIndex }), getClientKind: () => "cli" };
    expect(await tryDispatchAuditRpc(ctx, "audit.exportAll", {}, "c1")).toEqual([]);
  });
});
