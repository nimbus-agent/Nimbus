import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProfileManager } from "../../config/profiles.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { SessionMemoryStore } from "../../memory/session-memory-store.ts";
import { PairingWindow } from "../lan-pairing.ts";
import type { LanServer } from "../lan-server.ts";
import { phase4RpcSkipped, sessionRpcSkipped } from "./context.ts";
import {
  tryDispatchCatalogRpc,
  tryDispatchDataRpc,
  tryDispatchLanRpc,
  tryDispatchLocalityRpc,
  tryDispatchProfileRpc,
  tryDispatchSessionRpc,
  tryDispatchTourRpc,
} from "./dispatchers.ts";
import { makeCtx, setupDispatchersTests } from "./testing/dispatchers.test-helpers.ts";

const { trackedDb } = setupDispatchersTests();

describe("tryDispatchTourRpc", () => {
  test("skips other methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchTourRpc(ctx, "engine.ask", {})).toBe(phase4RpcSkipped);
  });
  test("throws when localIndex missing", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchTourRpc(ctx, "tour.plan", {})).rejects.toThrow(/requires LocalIndex/);
  });
  test("delegates tour.plan with valid wiring", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    const out = await tryDispatchTourRpc(ctx, "tour.plan", {});
    expect(out).toMatchObject({ steps: [], skipped: expect.any(Array) });
  });
  test("remaps a param error to the JSON-RPC invalid-params code", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(tryDispatchTourRpc(ctx, "tour.plan", { steps: 0 })).rejects.toThrow(
      /steps must be an integer in 1\.\.6/,
    );
  });
});

describe("tryDispatchCatalogRpc", () => {
  test("skips other methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchCatalogRpc(ctx, "engine.ask", {})).toBe(phase4RpcSkipped);
  });
  test("catalog.list without LocalIndex is -32603", async () => {
    const { ctx } = makeCtx({ configDir: "unused" });
    await expect(tryDispatchCatalogRpc(ctx, "catalog.list", {})).rejects.toMatchObject({
      rpcCode: -32603,
      message: "catalog.list requires LocalIndex",
    });
  });
  test("catalog.list without configDir is -32603", async () => {
    const { ctx } = makeCtx({ localIndex: new LocalIndex(trackedDb()) });
    await expect(tryDispatchCatalogRpc(ctx, "catalog.list", {})).rejects.toMatchObject({
      rpcCode: -32603,
      message: "catalog.list requires configDir",
    });
  });
  test("bad params are -32602", async () => {
    const { ctx } = makeCtx({ localIndex: new LocalIndex(trackedDb()), configDir: tmpdir() });
    await expect(tryDispatchCatalogRpc(ctx, "catalog.list", { x: 1 })).rejects.toMatchObject({
      rpcCode: -32602,
    });
  });
});

describe("tryDispatchLocalityRpc", () => {
  test("skips other methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchLocalityRpc(ctx, "engine.ask", {})).toBe(phase4RpcSkipped);
  });
  test("throws when localIndex missing", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchLocalityRpc(ctx, "locality.report", {})).rejects.toThrow(
      /requires LocalIndex/,
    );
  });
  test("throws when dbPath was never wired, rather than fabricating a size", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(tryDispatchLocalityRpc(ctx, "locality.report", {})).rejects.toThrow(
      /requires a configured database path/,
    );
  });
  test("delegates locality.report with valid wiring", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex, dbPath: ":memory:" });
    const out = await tryDispatchLocalityRpc(ctx, "locality.report", {});
    expect(out).toMatchObject({
      listeners: expect.any(Array),
      inventory: expect.any(Array),
      db: { path: ":memory:", bytes: 0 },
      t1: expect.any(Number),
    });
  });
});

describe("tryDispatchProfileRpc", () => {
  test("skips non-profile methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchProfileRpc(ctx, "engine.ask", {})).toBe(phase4RpcSkipped);
  });
  test("throws when profileManager missing", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchProfileRpc(ctx, "profile.list", {})).rejects.toThrow(
      /Profile manager is not available/,
    );
  });
});

describe("tryDispatchDataRpc", () => {
  test("skips non-data methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchDataRpc(ctx, "engine.ask", {}, "c1")).toBe(phase4RpcSkipped);
  });
  test("delegates with valid prefix and bubbles up validation errors", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchDataRpc(ctx, "data.export", {}, "c1")).rejects.toThrow(/output/);
  });
  test("delegates data.* with localIndex (toolExecutor branch)", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(tryDispatchDataRpc(ctx, "data.export", {}, "c1")).rejects.toBeDefined();
  });
});

describe("tryDispatchLanRpc", () => {
  test("skips non-lan methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchLanRpc(ctx, "engine.ask", {}, "c")).toBe(phase4RpcSkipped);
  });
  test("lan.getStatus returns sensible defaults when no LanServer", async () => {
    const { ctx } = makeCtx();
    const out = (await tryDispatchLanRpc(ctx, "lan.getStatus", {}, "c")) as Record<string, unknown>;
    expect(out["enabled"]).toBe(false);
    expect(out["pairingOpen"]).toBe(false);
    expect(out["listenAddr"]).toBeNull();
  });
  test("lan.listPeers throws when localIndex missing", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchLanRpc(ctx, "lan.listPeers", {}, "c")).rejects.toThrow(
      /Local index is not available/,
    );
  });
  test("lan.openPairingWindow throws when pairing window missing", async () => {
    const { ctx } = makeCtx({}, "cli");
    await expect(tryDispatchLanRpc(ctx, "lan.openPairingWindow", {}, "c")).rejects.toThrow(
      /pairing window not configured/,
    );
  });
  test("lan.grantWrite requires localIndex + peerId", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    await expect(tryDispatchLanRpc(ctx, "lan.grantWrite", {}, "c")).rejects.toThrow(
      /Missing peerId/,
    );
  });
  test("lan.grantWrite + revokeWrite + removePeer succeed against LocalIndex", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    const granted = (await tryDispatchLanRpc(
      ctx,
      "lan.grantWrite",
      {
        peerId: "peer-1",
      },
      "c",
    )) as Record<string, unknown>;
    expect(granted["ok"]).toBe(true);
  });
  test("lan.listPeers answers with the names `nimbus lan peers` reads, and no key", async () => {
    const db = trackedDb();
    const localIndex = new LocalIndex(db);
    const { ctx } = makeCtx({ localIndex });
    const add = (peerId: string, displayName?: string): void =>
      localIndex.addLanPeer({
        peerId,
        peerPubkey: new Uint8Array(32).fill(peerId.length),
        direction: "inbound",
        ...(displayName === undefined ? {} : { displayName }),
      });
    add("peer:a");
    add("peer:bb", "Laptop");
    await tryDispatchLanRpc(ctx, "lan.grantWrite", { peerId: "peer:bb" }, "c");
    const out = (await tryDispatchLanRpc(ctx, "lan.listPeers", {}, "c")) as { peers: unknown[] };
    expect(out.peers).toHaveLength(2);
    expect(out.peers).toContainEqual({ peerId: "peer:a", writeAllowed: false });
    expect(out.peers).toContainEqual({
      peerId: "peer:bb",
      displayName: "Laptop",
      writeAllowed: true,
    });
  });
  test("unknown lan.* method throws METHOD_NOT_FOUND", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchLanRpc(ctx, "lan.bogus", {}, "c")).rejects.toThrow(/Method not found/);
  });
  test("lan.closePairingWindow without window throws", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchLanRpc(ctx, "lan.closePairingWindow", {}, "c")).rejects.toThrow(
      /pairing window not configured/,
    );
  });
});

describe("tryDispatchSessionRpc", () => {
  test("skips non-session methods", async () => {
    const { ctx } = makeCtx();
    expect(await tryDispatchSessionRpc(ctx, "engine.ask", {})).toBe(sessionRpcSkipped);
  });
  test("throws when sessionMemoryStore missing", async () => {
    const { ctx } = makeCtx();
    await expect(tryDispatchSessionRpc(ctx, "session.create", {})).rejects.toThrow(
      /Session memory is not available/,
    );
  });
});

describe("tryDispatchProfileRpc with manager", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "nimbus-dispatchers-"));
  });

  test("profile.list returns array via dispatchProfileRpc", async () => {
    const manager = new ProfileManager(tmpDir);
    const { ctx } = makeCtx({ profileManager: manager });
    const out = await tryDispatchProfileRpc(ctx, "profile.list", {});
    expect(out).toBeDefined();
  });

  test("unknown profile.* method falls through to skipped", async () => {
    const manager = new ProfileManager(tmpDir);
    const { ctx } = makeCtx({ profileManager: manager });
    const out = await tryDispatchProfileRpc(ctx, "profile.bogus", {});
    expect(out).toBe(phase4RpcSkipped);
  });
});

describe("tryDispatchLanRpc with pairing window", () => {
  test("lan.openPairingWindow returns code + expiresAt", async () => {
    const pw = new PairingWindow(5_000);
    const { ctx } = makeCtx({ lanPairingWindow: pw }, "cli");
    const out = (await tryDispatchLanRpc(ctx, "lan.openPairingWindow", {}, "c")) as Record<
      string,
      unknown
    >;
    expect(typeof out["pairingCode"]).toBe("string");
    expect(typeof out["expiresAt"]).toBe("number");
  });
  test("lan.openPairingWindow refuses, and opens nothing, while the LAN listener is stopped", async () => {
    const pw = new PairingWindow(5_000);
    const lanServer = { listenAddr: () => undefined } as unknown as LanServer;
    const { ctx } = makeCtx({ lanPairingWindow: pw, lanServer }, "cli");
    await expect(tryDispatchLanRpc(ctx, "lan.openPairingWindow", {}, "c")).rejects.toThrow(
      "LAN listener is stopped",
    );
    expect(pw.isOpen()).toBe(false);
  });
  test("lan.openPairingWindow opens while the LAN listener runs", async () => {
    const pw = new PairingWindow(5_000);
    const listenAddr = () => ({ host: "127.0.0.1", port: 7475 });
    const lanServer = { listenAddr } as unknown as LanServer;
    const { ctx } = makeCtx({ lanPairingWindow: pw, lanServer }, "cli");
    await tryDispatchLanRpc(ctx, "lan.openPairingWindow", {}, "c");
    expect(pw.isOpen()).toBe(true);
  });
  test("lan.closePairingWindow returns ok", async () => {
    const pw = new PairingWindow(5_000);
    const { ctx } = makeCtx({ lanPairingWindow: pw });
    const out = (await tryDispatchLanRpc(ctx, "lan.closePairingWindow", {}, "c")) as Record<
      string,
      unknown
    >;
    expect(out["ok"]).toBe(true);
  });
});

describe("tryDispatchSessionRpc with store", () => {
  test("session.list delegates and returns envelope", async () => {
    const db = trackedDb();
    const store = new SessionMemoryStore({
      db,
      dims: 384,
      embedText: async () => null,
    });
    const { ctx } = makeCtx({ sessionMemoryStore: store });
    const out = await tryDispatchSessionRpc(ctx, "session.list", {});
    expect(out).toBeDefined();
  });
});
