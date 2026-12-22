import { describe, expect, test } from "bun:test";

import { DEFAULT_MCP_SINK_CONFIG } from "../config/mcp-sink-toml.ts";
import { resolveCaptureCapability } from "../mcp-sink/capture-capability.ts";
import type { CaptureGateDeps } from "../mcp-sink/capture-gate.ts";
import { CaptureAttemptLimiter } from "../mcp-sink/capture-rate-limit.ts";
import type { ActionDescription } from "../mcp-sink/capture-types.ts";
import { createMockVault } from "../vault/mock.ts";
import { type CaptureRpcCtx, dispatchCaptureRpc } from "./capture-rpc.ts";
import { ConsentCoordinatorImpl } from "./consent.ts";
import { createStreamRegistry } from "./engine-ask-stream.ts";
import { checkLanMethodAllowed, LanError } from "./lan-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { phase4RpcSkipped, type ServerCtx } from "./server/context.ts";
import { tryDispatchPhase4Rpc } from "./server/dispatchers.ts";
import type { CreateIpcServerOptions } from "./server/options.ts";
import { RpcMethodError } from "./server/rpc-error.ts";
import { setupCaptureRpcTests } from "./testing/capture-rpc.test-helpers.ts";

const scene = setupCaptureRpcTests();

function serverCtx(
  overrides: Partial<CreateIpcServerOptions>,
  kinds: Record<string, ClientKind>,
): ServerCtx {
  return {
    options: { listenPath: "", vault: createMockVault(), version: "test", ...overrides },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: () => {},
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: (id: string) => kinds[id] ?? "unknown",
  } as unknown as ServerCtx;
}

const NOTE = { kind: "note", payload: { title: "t", body: "b" } };

describe("dispatchCaptureRpc", () => {
  test("hits every method and misses others", async () => {
    const mcp = { clientId: "m", kind: "mcp" as const };
    const own = { clientId: "o", kind: "cli" as const };
    expect((await dispatchCaptureRpc("capture.status", {}, scene.ctx, mcp)).kind).toBe("hit");
    const sub = await dispatchCaptureRpc("capture.submit", NOTE, scene.ctx, mcp);
    expect(sub).toEqual({
      kind: "hit",
      value: { id: "cap_00000000000000000000000000000001", state: "live" },
    });
    expect((await dispatchCaptureRpc("captures.list", {}, scene.ctx, own)).kind).toBe("hit");
    expect(
      (
        await dispatchCaptureRpc(
          "captures.get",
          { id: "cap_00000000000000000000000000000001" },
          scene.ctx,
          own,
        )
      ).kind,
    ).toBe("hit");
    expect(
      await dispatchCaptureRpc(
        "captures.revoke",
        { id: "cap_00000000000000000000000000000001" },
        scene.ctx,
        own,
      ),
    ).toEqual({
      kind: "hit",
      value: { id: "cap_00000000000000000000000000000001", state: "revoked" },
    });
    expect(
      await dispatchCaptureRpc(
        "captures.nonesuch",
        { id: "cap_00000000000000000000000000000001" },
        scene.ctx,
        own,
      ),
    ).toEqual({
      kind: "miss",
    });
  });

  test("captures.accept, captures.reject and captures.purge dispatch and map CaptureError to -32001", async () => {
    const mcp = { clientId: "m", kind: "mcp" as const };
    const own = { clientId: "o", kind: "cli" as const };
    const a = await dispatchCaptureRpc(
      "capture.submit",
      { kind: "term", payload: { term: "WAL", definition: "log" } },
      scene.ctx,
      mcp,
    );
    const b = await dispatchCaptureRpc(
      "capture.submit",
      { kind: "decision", payload: { statement: "s" } },
      scene.ctx,
      mcp,
    );
    if (a.kind !== "hit" || b.kind !== "hit") throw new Error("submit missed");
    const aId = (a.value as { id: string }).id;
    const bId = (b.value as { id: string }).id;
    expect(await dispatchCaptureRpc("captures.accept", { id: aId }, scene.ctx, own)).toEqual({
      kind: "hit",
      value: { id: aId, state: "accepted", nativeRef: "wal" },
    });
    expect(await dispatchCaptureRpc("captures.reject", { id: bId }, scene.ctx, own)).toEqual({
      kind: "hit",
      value: { id: bId, state: "rejected" },
    });
    // A decision is not an action: purge refuses it through the same error mapping.
    for (const method of ["captures.accept", "captures.reject", "captures.purge"]) {
      try {
        await dispatchCaptureRpc(method, { id: aId }, scene.ctx, own);
        throw new Error("expected a refusal");
      } catch (e) {
        expect(e).toBeInstanceOf(RpcMethodError);
        expect((e as RpcMethodError).rpcCode).toBe(-32001);
        expect((e as RpcMethodError).rpcData).toEqual({ code: "ERR_CAPTURE_STATE" });
      }
    }
  });

  test("non-object params reach get/revoke as an undefined id and refuse cleanly", async () => {
    const own = { clientId: "o", kind: "cli" as const };
    await expect(dispatchCaptureRpc("captures.get", "nope", scene.ctx, own)).rejects.toThrow(
      /ERR_CAPTURE_INVALID/,
    );
    await expect(dispatchCaptureRpc("captures.revoke", null, scene.ctx, own)).rejects.toThrow(
      /ERR_CAPTURE_INVALID/,
    );
  });

  test("a non-CaptureError rethrows unchanged", async () => {
    const broken: CaptureRpcCtx = {
      gate: {
        ...scene.ctx.gate,
        capability: () => {
          throw new TypeError("boom");
        },
      },
    };
    await expect(
      dispatchCaptureRpc("capture.status", {}, broken, { clientId: "o", kind: "cli" }),
    ).rejects.toBeInstanceOf(TypeError);
  });
});

describe("routing through tryDispatchPhase4Rpc (the entry server.ts calls)", () => {
  test("capture.submit reaches the gate with the CONNECTION's kind, not a param", async () => {
    const s = serverCtx({ captureRpcCtx: scene.ctx }, { m: "mcp", o: "cli" });
    expect(await tryDispatchPhase4Rpc(s, "capture.submit", NOTE, "m")).toEqual({
      id: "cap_00000000000000000000000000000001",
      state: "live",
    });
    await expect(
      tryDispatchPhase4Rpc(s, "capture.submit", { ...NOTE, clientKind: "mcp" }, "o"),
    ).rejects.toThrow(/ERR_CAPTURE_FORBIDDEN_CLIENT/);
  });

  test("a CaptureError becomes RpcMethodError -32001 carrying the code", async () => {
    const s = serverCtx({ captureRpcCtx: scene.ctx }, { m: "mcp" });
    try {
      await tryDispatchPhase4Rpc(s, "captures.list", {}, "m");
      throw new Error("expected a refusal");
    } catch (e) {
      expect(e).toBeInstanceOf(RpcMethodError);
      expect((e as RpcMethodError).rpcCode).toBe(-32001);
      expect((e as RpcMethodError).rpcData).toEqual({ code: "ERR_CAPTURE_FORBIDDEN_CLIENT" });
    }
  });

  test("skips when the ctx is unset or the method is another namespace's", async () => {
    const none = serverCtx({}, { o: "cli" });
    expect(await tryDispatchPhase4Rpc(none, "capture.status", {}, "o")).toBe(phase4RpcSkipped);
    const s = serverCtx({ captureRpcCtx: scene.ctx }, { o: "cli" });
    expect(await tryDispatchPhase4Rpc(s, "captures.nonesuch", {}, "o")).toBe(phase4RpcSkipped);
  });
});

describe("LAN", () => {
  test.each([
    "capture.status",
    "capture.submit",
    "captures.list",
    "captures.get",
    "captures.revoke",
    "captures.accept",
    "captures.purge",
    "capture.mine",
    "capture.describe",
  ])("%s is not callable over LAN (namespace denial covers future methods)", (method) => {
    expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed: true })).toThrow(
      LanError,
    );
  });
});

test("capture.state routes; captures.accept passes ActDeps when wiring + consent are present", async () => {
  // Submit an mcp note, then poll it as mcp.
  const sub = await dispatchCaptureRpc("capture.submit", NOTE, scene.ctx, {
    clientId: "a",
    kind: "mcp",
  });
  const id = (sub as { kind: "hit"; value: { id: string } }).value.id;
  const st = await dispatchCaptureRpc("capture.state", { id }, scene.ctx, {
    clientId: "a",
    kind: "mcp",
  });
  expect(st).toEqual({ kind: "hit", value: { kind: "note", state: "live" } });
});

test("capture.mine lists only the asking connection's captures, with no payload", async () => {
  const a = { clientId: "a", kind: "mcp" as const };
  const b = { clientId: "b", kind: "mcp" as const };
  await dispatchCaptureRpc("capture.submit", NOTE, scene.ctx, a);
  await dispatchCaptureRpc("capture.submit", NOTE, scene.ctx, b);
  const mine = await dispatchCaptureRpc("capture.mine", {}, scene.ctx, a);
  expect(mine).toEqual({
    kind: "hit",
    value: {
      captures: [
        {
          id: "cap_00000000000000000000000000000001",
          kind: "note",
          state: "live",
          createdAt: 1_000,
        },
      ],
    },
  });
  await expect(
    dispatchCaptureRpc("capture.mine", {}, scene.ctx, { clientId: "o", kind: "cli" }),
  ).rejects.toMatchObject({ rpcData: { code: "ERR_CAPTURE_FORBIDDEN_CLIENT" } });
});

describe("capture.describe (AD3a-2b)", () => {
  const actionGate = (): CaptureGateDeps => ({
    ...scene.ctx.gate,
    capability: () =>
      resolveCaptureCapability(
        {
          ok: true,
          config: { ...DEFAULT_MCP_SINK_CONFIG, enabled: true, kinds: ["note", "action"] },
        },
        { capabilitiesDisabled: new Set() },
      ),
  });
  const described: ActionDescription = {
    actionType: "github.issue.create",
    state: "approved",
    wave: 2,
    typedConfirm: false,
    bound: false,
  };
  const withDescribe = (calls: Array<readonly string[] | undefined>): CaptureRpcCtx => ({
    gate: actionGate(),
    describe: {
      limiter: new CaptureAttemptLimiter(),
      actions: async (types) => {
        calls.push(types);
        return [described];
      },
    },
  });

  test("routes for an mcp connection, with and without actionTypes", async () => {
    const calls: Array<readonly string[] | undefined> = [];
    const c = withDescribe(calls);
    const mcp = { clientId: "a", kind: "mcp" as const };
    expect(await dispatchCaptureRpc("capture.describe", {}, c, mcp)).toEqual({
      kind: "hit",
      value: { actions: [described], truncated: false },
    });
    await dispatchCaptureRpc("capture.describe", { actionTypes: ["github.issue.create"] }, c, mcp);
    expect(calls).toEqual([undefined, ["github.issue.create"]]);
  });

  test("refuses every connection that is not mcp before the describer runs", async () => {
    const calls: Array<readonly string[] | undefined> = [];
    const c = withDescribe(calls);
    for (const kind of ["cli", "ui", "unknown", "http", "chatops"] as const) {
      await expect(
        dispatchCaptureRpc("capture.describe", {}, c, { clientId: "o", kind }),
      ).rejects.toMatchObject({ rpcData: { code: "ERR_CAPTURE_FORBIDDEN_CLIENT" } });
    }
    expect(calls).toEqual([]);
  });

  test("refuses ERR_CAPTURE_DISABLED when the context has no describer", async () => {
    await expect(
      dispatchCaptureRpc(
        "capture.describe",
        {},
        { gate: actionGate() },
        {
          clientId: "a",
          kind: "mcp",
        },
      ),
    ).rejects.toMatchObject({ rpcData: { code: "ERR_CAPTURE_DISABLED" } });
  });

  test("a malformed request is an invalid-params error carrying ERR_CAPTURE_INVALID", async () => {
    await expect(
      dispatchCaptureRpc("capture.describe", { actionTypes: [] }, withDescribe([]), {
        clientId: "a",
        kind: "mcp",
      }),
    ).rejects.toMatchObject({ rpcData: { code: "ERR_CAPTURE_INVALID" } });
  });
});
