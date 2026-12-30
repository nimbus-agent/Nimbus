/**
 * dispatchers-coverage.profile-lan-and-session.test.ts
 *
 * Branch-coverage tests for `dispatchers.ts`: profile, data, LAN and session.
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../../index/local-index.ts";
import { SessionMemoryStore } from "../../memory/session-memory-store.ts";
import type { PairingWindow } from "../lan-pairing.ts";
import type { ServerCtx } from "./context.ts";
import {
  tryDispatchDataRpc,
  tryDispatchLanRpc,
  tryDispatchProfileRpc,
  tryDispatchSessionRpc,
} from "./dispatchers.ts";
import { RpcMethodError } from "./rpc-error.ts";
import { setupDispatchersTests } from "./testing/dispatchers.test-helpers.ts";
import { makeCtx } from "./testing/dispatchers-coverage.test-helpers.ts";

const { openDbs, trackedDb } = setupDispatchersTests();

// ---------------------------------------------------------------------------
// Profile RPC — error catch
// ---------------------------------------------------------------------------
describe("tryDispatchProfileRpc — error remapping + miss", () => {
  test("ProfileRpcError from inner dispatch remaps to RpcMethodError", async () => {
    // profile.create without required params → ProfileRpcError inside dispatchProfileRpc
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-prof-"));
    const { ProfileManager } = await import("../../config/profiles.ts");
    const manager = new ProfileManager(tmp);
    const ctx = makeCtx({ profileManager: manager });
    let caught: unknown;
    try {
      // profile.create with missing name → inner ProfileRpcError
      await tryDispatchProfileRpc(ctx, "profile.create", {});
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
  });
});

// ---------------------------------------------------------------------------
// Data RPC — platform branches + catch
// ---------------------------------------------------------------------------
describe("tryDispatchDataRpc — platform detection branches", () => {
  test("data.export with a local index is routed, and refused without a passphrase", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const ctx = makeCtx({ localIndex });
    const refused = await tryDispatchDataRpc(
      ctx,
      "data.export",
      { output: "/tmp/out.zip" },
      "c1",
    ).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RpcMethodError);
    expect(refused).toMatchObject({ rpcCode: -32602, message: "Missing param: passphrase" });
  });
});

// ---------------------------------------------------------------------------
// LAN RPC — revokeWrite + removePeer + lan.getStatus with lanServer + lanPairingWindow
// ---------------------------------------------------------------------------
describe("tryDispatchLanRpc — additional switch arms + optional branches", () => {
  test("lan.revokeWrite with peerId succeeds", async () => {
    const localIndex = new LocalIndex(trackedDb());
    const ctx = makeCtx({ localIndex });
    // First grant, then revoke
    await tryDispatchLanRpc(ctx, "lan.grantWrite", { peerId: "p1" }, "c");
    const out = (await tryDispatchLanRpc(ctx, "lan.revokeWrite", { peerId: "p1" }, "c")) as Record<
      string,
      unknown
    >;
    expect(out["ok"]).toBe(true);
  });

  test("lan.removePeer with peerId succeeds", async () => {
    const localIndex = new LocalIndex(trackedDb());
    const ctx = makeCtx({ localIndex });
    const out = (await tryDispatchLanRpc(ctx, "lan.removePeer", { peerId: "p2" }, "c")) as Record<
      string,
      unknown
    >;
    expect(out["ok"]).toBe(true);
  });

  test("lan.getStatus with active PairingWindow (pairingOpen=true, covers ?? false branch)", async () => {
    // lanPairingWindow present and open → pairingOpen = true (covers the pw?.isOpen() ?? false branch)
    const pairingWindowMock: PairingWindow = {
      open: () => {},
      close: () => {},
      isOpen: () => true,
      getExpiresAt: () => Date.now() + 5000,
      consume: () => false,
      consumeAt: () => false,
    } as unknown as PairingWindow;
    const ctx = makeCtx({ lanPairingWindow: pairingWindowMock });
    const out = (await tryDispatchLanRpc(ctx, "lan.getStatus", {}, "c")) as Record<string, unknown>;
    expect(out["pairingOpen"]).toBe(true);
  });

  test("lan.getStatus with lanServer wired (enabled=true, listenAddr non-null)", async () => {
    // lanServer present → enabled = true, listenAddr = lanServer.listenAddr() ?? null
    const fakeLanServer = {
      listenAddr: () => ({ host: "127.0.0.1", port: 7474 }),
    } as unknown as NonNullable<ServerCtx["options"]["lanServer"]>;
    const ctx = makeCtx({ lanServer: fakeLanServer });
    const out = (await tryDispatchLanRpc(ctx, "lan.getStatus", {}, "c")) as Record<string, unknown>;
    expect(out["enabled"]).toBe(true);
    expect(out["listenAddr"]).toMatchObject({ host: "127.0.0.1", port: 7474 });
  });

  test("lan.openPairingWindow: getExpiresAt returns non-null (covers ?? Date.now() branch)", async () => {
    // getExpiresAt returns a value → branch = the non-null arm (not `?? Date.now()`)
    const fakeWindow: PairingWindow = {
      open: () => {},
      close: () => {},
      isOpen: () => false,
      getExpiresAt: () => 9999999,
      consume: () => false,
      consumeAt: () => false,
    } as unknown as PairingWindow;
    const ctx = makeCtx({ lanPairingWindow: fakeWindow }, "cli");
    const out = (await tryDispatchLanRpc(ctx, "lan.openPairingWindow", {}, "c")) as Record<
      string,
      unknown
    >;
    expect(out["expiresAt"]).toBe(9999999);
  });
});

// ---------------------------------------------------------------------------
// Session RPC — error catch + final throw
// ---------------------------------------------------------------------------
describe("tryDispatchSessionRpc — error remapping + method-not-found", () => {
  function makeSessionStore(): SessionMemoryStore {
    const db = new Database(":memory:");
    openDbs.push(db);
    LocalIndex.ensureSchema(db);
    return new SessionMemoryStore({
      db,
      dims: 384,
      embedText: async () => null,
    });
  }

  test("session.list dispatches and returns sessions array (hit path — covers b1 on line 743)", async () => {
    const store = makeSessionStore();
    const ctx = makeCtx({ sessionMemoryStore: store });
    const out = (await tryDispatchSessionRpc(ctx, "session.list", {})) as Record<string, unknown>;
    expect(Array.isArray(out["sessions"])).toBe(true);
  });

  test("SessionRpcError from inner dispatch remaps to RpcMethodError", async () => {
    // session.append with invalid params → SessionRpcError(-32602)
    const store = makeSessionStore();
    const ctx = makeCtx({ sessionMemoryStore: store });
    let caught: unknown;
    try {
      await tryDispatchSessionRpc(ctx, "session.append", null);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
    if (caught instanceof RpcMethodError) {
      expect(caught.rpcCode).toBe(-32602);
    }
  });

  test("non-SessionRpcError propagates unchanged", async () => {
    const badStore = {
      listSessions() {
        throw new Error("raw session error");
      },
    } as unknown as SessionMemoryStore;
    const ctx = makeCtx({ sessionMemoryStore: badStore });
    await expect(tryDispatchSessionRpc(ctx, "session.list", {})).rejects.toThrow(
      "raw session error",
    );
  });

  test("unknown session.* method throws -32601", async () => {
    const store = makeSessionStore();
    const ctx = makeCtx({ sessionMemoryStore: store });
    let caught: unknown;
    try {
      await tryDispatchSessionRpc(ctx, "session.__bogus__", {});
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
    if (caught instanceof RpcMethodError) {
      expect(caught.rpcCode).toBe(-32601);
    }
  });
});
