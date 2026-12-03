/**
 * I62 — a secret-carrying IPC method runs only on a local connection that completed the
 * gateway's key-file proof (design `2026-12-02-ipc-secret-channel-design.md` §5.3).
 *
 * Production wiring: `ipc/server/server.ts` `dispatchMethod`, before any routing. LAN refuses
 * every one of these methods outright (`ipc/lan-rpc.ts`), and no HTTP route reaches them.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";

import { checkLanMethodAllowed } from "../ipc/lan-rpc.ts";
import { proofKeyFileName } from "../ipc/proof/ipc-proof-crypto.ts";
import { SECRET_IPC_METHODS } from "../ipc/proof/secret-ipc-methods.ts";
import { createIpcServer } from "../ipc/server/server.ts";
import { proveConnection } from "../ipc/testing/prove-connection.test-helpers.ts";
import type { IPCServer } from "../ipc/types.ts";
import { createMockVault } from "../vault/mock.ts";

const servers: IPCServer[] = [];
const sockets: net.Socket[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const s of servers.splice(0)) await s.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Reply = {
  id?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

/** A minimal NDJSON client over one real socket. */
async function connectRaw(
  path: string,
): Promise<(method: string, params: unknown) => Promise<Reply>> {
  const sock = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.createConnection(path, () => resolve(s));
    s.once("error", reject);
  });
  sockets.push(sock);
  sock.setEncoding("utf8");
  let buffer = "";
  let nextId = 1;
  const waiting = new Map<number, (r: Reply) => void>();
  sock.on("data", (chunk: string) => {
    buffer += chunk;
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      const msg = JSON.parse(buffer.slice(0, nl)) as Reply;
      buffer = buffer.slice(nl + 1);
      if (typeof msg.id === "number") waiting.get(msg.id)?.(msg);
    }
  });
  return (method, params) => {
    const id = nextId++;
    const reply = new Promise<Reply>((resolve) => waiting.set(id, resolve));
    sock.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return reply;
  };
}

async function startServer(): Promise<{
  path: string;
  keyPath: string;
  vault: ReturnType<typeof createMockVault>;
}> {
  const root = mkdtempSync(join(tmpdir(), "nimbus-i62-"));
  dirs.push(root);
  const path =
    platform() === "win32" ? String.raw`\\.\pipe\nimbus-i62-` + randomUUID() : join(root, "s.sock");
  const dataDir = join(root, "data");
  const vault = createMockVault();
  const server = createIpcServer({
    listenPath: path,
    vault,
    version: "0.0.0-test",
    dataDir,
    proofLog: () => {},
  });
  servers.push(server);
  await server.start();
  return { path, keyPath: join(dataDir, proofKeyFileName(path, process.platform)), vault };
}

const asResult =
  (call: (m: string, p: unknown) => Promise<Reply>) =>
  async (m: string, p: unknown): Promise<unknown> => {
    const r = await call(m, p);
    if (r.error !== undefined) throw new Error(r.error.message ?? "error");
    return r.result;
  };

describe("I62 — a secret-carrying IPC method runs only on a proven connection", () => {
  test("every secret-carrying method is refused before the proof, with no echo of its params", async () => {
    const { path } = await startServer();
    const call = await connectRaw(path);
    for (const method of SECRET_IPC_METHODS) {
      const r = await call(method, { token: "never-echoed-sentinel", key: "k", value: "v" });
      expect(r.error?.message, method).toBe("ERR_CHANNEL_UNPROVEN");
      expect(JSON.stringify(r.error), method).not.toContain("never-echoed-sentinel");
    }
  });

  test("a refused vault.set never reaches the Vault", async () => {
    const { path, vault } = await startServer();
    const call = await connectRaw(path);
    expect((await call("vault.set", { key: "i62.probe", value: "secret" })).error?.message).toBe(
      "ERR_CHANNEL_UNPROVEN",
    );
    expect(await vault.get("i62.probe")).toBeNull();
  });

  test("after the proof the same connection is admitted; another connection is still refused", async () => {
    const { path, keyPath, vault } = await startServer();
    const proven = await connectRaw(path);
    await proveConnection(asResult(proven), keyPath);
    expect((await proven("vault.set", { key: "i62.ok", value: "v" })).error).toBeUndefined();
    expect(await vault.get("i62.ok")).toBe("v");
    const other = await connectRaw(path);
    expect((await other("vault.get", { key: "i62.ok" })).error?.message).toBe(
      "ERR_CHANNEL_UNPROVEN",
    );
  });

  test("a method that carries no secret is unaffected before the proof", async () => {
    const { path } = await startServer();
    const call = await connectRaw(path);
    expect((await call("gateway.ping", {})).error).toBeUndefined();
  });

  test("LAN refuses every secret-carrying method, even for a write-capable peer", () => {
    for (const method of SECRET_IPC_METHODS) {
      expect(
        () => checkLanMethodAllowed(method, { peerId: "peer:x", writeAllowed: true }),
        method,
      ).toThrow(/ERR_METHOD_NOT_ALLOWED/);
    }
  });
});
