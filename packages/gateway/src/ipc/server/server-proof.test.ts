/**
 * The proven local channel on a real `createIpcServer` (design
 * `2026-12-02-ipc-secret-channel-design.md` §5.1–§5.2): the key file exists exactly while the
 * server runs, and a raw client that reads it completes the handshake over the real transport.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";

import { createMockVault } from "../../vault/mock.ts";
import {
  computeProof,
  newNonce,
  PROOF_LABEL_CLIENT,
  PROOF_LABEL_SERVER,
  parseHex32,
  proofKeyFileName,
  proofMatches,
  toHex,
} from "../proof/ipc-proof-crypto.ts";
import { defaultProofKeyPublisher } from "../proof/ipc-proof-server.ts";
import type { IPCServer } from "../types.ts";
import { createIpcServer } from "./server.ts";

const servers: IPCServer[] = [];
const sockets: net.Socket[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const s of servers.splice(0)) await s.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function listenPath(): string {
  return platform() === "win32"
    ? String.raw`\\.\pipe\nimbus-proof-` + randomUUID()
    : join(tempDir("nimbus-proof-sock-"), "s.sock");
}

type Reply = { id?: unknown; result?: Record<string, unknown>; error?: { message?: string } };

class LineClient {
  private buffer = "";
  private readonly waiting = new Map<number, (r: Reply) => void>();
  private nextId = 1;
  private constructor(private readonly sock: net.Socket) {
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      this.buffer += chunk;
      for (let nl = this.buffer.indexOf("\n"); nl >= 0; nl = this.buffer.indexOf("\n")) {
        const msg = JSON.parse(this.buffer.slice(0, nl)) as Reply;
        this.buffer = this.buffer.slice(nl + 1);
        if (typeof msg.id === "number") this.waiting.get(msg.id)?.(msg);
      }
    });
  }
  static connect(path: string): Promise<LineClient> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(path, () => resolve(new LineClient(sock)));
      sockets.push(sock);
      sock.once("error", reject);
    });
  }
  /** Writes several requests in ONE chunk (pipelined) and resolves all replies. */
  callMany(calls: ReadonlyArray<{ method: string; params: unknown }>): Promise<Reply[]> {
    const ids = calls.map(() => this.nextId++);
    const replies = ids.map((id) => new Promise<Reply>((resolve) => this.waiting.set(id, resolve)));
    this.sock.write(
      calls.map((c, i) => `${JSON.stringify({ jsonrpc: "2.0", id: ids[i], ...c })}\n`).join(""),
    );
    return Promise.all(replies);
  }
  async call(method: string, params: unknown): Promise<Reply> {
    const [r] = await this.callMany([{ method, params }]);
    if (r === undefined) throw new Error("no reply");
    return r;
  }
}

async function startServer(): Promise<{ path: string; keyPath: string; stderr: string[] }> {
  const path = listenPath();
  const dataDir = join(tempDir("nimbus-proof-data-"), "data");
  const stderr: string[] = [];
  const server = createIpcServer({
    listenPath: path,
    vault: createMockVault(),
    version: "0.0.0-test",
    dataDir,
    proofLog: (m) => stderr.push(m),
  });
  servers.push(server);
  await server.start();
  return { path, keyPath: join(dataDir, proofKeyFileName(path, process.platform)), stderr };
}

async function handshake(c: LineClient, key: Uint8Array): Promise<Reply> {
  const cn = newNonce();
  const r1 = await c.call("session.prove", { clientNonce: toHex(cn) });
  const sn = parseHex32(r1.result?.["serverNonce"]);
  const sp = parseHex32(r1.result?.["serverProof"]);
  if (sn === undefined || sp === undefined) throw new Error("bad prove reply");
  expect(proofMatches(computeProof(key, PROOF_LABEL_SERVER, cn, sn), sp)).toBe(true);
  return c.call("session.proveClient", {
    clientProof: toHex(computeProof(key, PROOF_LABEL_CLIENT, cn, sn)),
  });
}

describe("createIpcServer — proven local channel", () => {
  test("the key file exists while the server runs and is gone after stop", async () => {
    const { keyPath } = await startServer();
    expect(readFileSync(keyPath, "utf8")).toMatch(/^[0-9a-f]{64}$/);
    const server = servers.pop();
    await server?.stop();
    expect(existsSync(keyPath)).toBe(false);
  });

  test("a raw client that reads the key file completes the handshake", async () => {
    const { path, keyPath } = await startServer();
    const key = parseHex32(readFileSync(keyPath, "utf8"));
    if (key === undefined) throw new Error("no key");
    const c = await LineClient.connect(path);
    expect((await handshake(c, key)).result).toEqual({ proven: true });
  });

  test("two connections are independent", async () => {
    const { path, keyPath } = await startServer();
    const key = parseHex32(readFileSync(keyPath, "utf8"));
    if (key === undefined) throw new Error("no key");
    const a = await LineClient.connect(path);
    const b = await LineClient.connect(path);
    expect((await handshake(a, key)).result).toEqual({ proven: true });
    const r = await b.call("session.proveClient", { clientProof: "00".repeat(32) });
    expect(r.error?.message).toBe("ERR_PROOF_REFUSED");
    // B's failure is its own: a fresh connection still proves.
    const fresh = await LineClient.connect(path);
    expect((await handshake(fresh, key)).result).toEqual({ proven: true });
  });

  test("pipelined prove + a guessed client proof is refused", async () => {
    const { path } = await startServer();
    const c = await LineClient.connect(path);
    const [r1, r2] = await c.callMany([
      { method: "session.prove", params: { clientNonce: toHex(newNonce()) } },
      { method: "session.proveClient", params: { clientProof: "ab".repeat(32) } },
    ]);
    expect(r1?.result?.["serverNonce"]).toMatch(/^[0-9a-f]{64}$/);
    expect(r2?.error?.message).toBe("ERR_PROOF_REFUSED");
  });

  test("the server logs readiness without key bytes", async () => {
    const { keyPath, stderr } = await startServer();
    const hex = readFileSync(keyPath, "utf8");
    expect(stderr.some((l) => l.includes("ipc proof: ready"))).toBe(true);
    for (const l of stderr) expect(l).not.toContain(hex);
  });

  test("a second server that loses the bind leaves the live server's key and proof intact", async () => {
    // The `hostPlatform` seam drives the node:net arm (the Windows transport) on every OS: a second
    // listen on a live pipe / socket path fails, as a second gateway's does on Windows.
    const path = listenPath();
    const dataDir = join(tempDir("nimbus-proof-data-"), "data");
    const opts = {
      listenPath: path,
      vault: createMockVault(),
      version: "0",
      dataDir,
      proofLog: () => {},
    };
    const live = createIpcServer(opts, () => "win32");
    servers.push(live);
    await live.start();
    const keyPath = join(dataDir, proofKeyFileName(path, process.platform));
    const liveKeyHex = readFileSync(keyPath, "utf8");

    const loser = createIpcServer(opts, () => "win32");
    let bindFailed = false;
    try {
      await loser.start();
    } catch {
      bindFailed = true;
    }
    expect(bindFailed).toBe(true);
    await loser.stop();

    expect(readFileSync(keyPath, "utf8")).toBe(liveKeyHex);
    expect(readdirSync(dataDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    const key = parseHex32(liveKeyHex);
    if (key === undefined) throw new Error("no key");
    const c = await LineClient.connect(path);
    expect((await handshake(c, key)).result).toEqual({ proven: true });
  });

  test.skipIf(platform() === "win32")(
    "a second server on a live Unix socket is refused and leaves the live socket, key and proof intact",
    async () => {
      const { path, keyPath } = await startServer();
      const liveKeyHex = readFileSync(keyPath, "utf8");
      const dataDir = join(keyPath, "..");
      const loser = createIpcServer({
        listenPath: path,
        vault: createMockVault(),
        version: "0",
        dataDir,
        proofLog: () => {},
      });
      let bindFailed = false;
      try {
        await loser.start();
      } catch {
        bindFailed = true;
      }
      expect(bindFailed).toBe(true);
      await loser.stop();

      expect(readFileSync(keyPath, "utf8")).toBe(liveKeyHex);
      const key = parseHex32(liveKeyHex);
      if (key === undefined) throw new Error("no key");
      const c = await LineClient.connect(path);
      expect((await handshake(c, key)).result).toEqual({ proven: true });
    },
  );

  for (const forced of [undefined, "win32"] as const) {
    test(`stop retires the key while the socket is still held (${forced ?? "native"} listener)`, async () => {
      // A replacement gateway can bind only once this one releases the socket. Retiring first
      // means that replacement's freshly committed key is never the file this stop deletes.
      const path = listenPath();
      const dataDir = join(tempDir("nimbus-proof-data-"), "data");
      const inner = defaultProofKeyPublisher(dataDir, path, () => {});
      let heldAtRetire: boolean | undefined;
      const server = createIpcServer(
        {
          listenPath: path,
          vault: createMockVault(),
          version: "0",
          dataDir,
          proofLog: () => {},
          proofKey: {
            ...inner,
            retire() {
              heldAtRetire = existsSync(path);
              inner.retire();
            },
          },
        },
        forced === undefined ? undefined : () => forced,
      );
      await server.start();
      await server.stop();
      expect(heldAtRetire).toBe(true);
    });
  }

  test("without a data dir, proof is unavailable", async () => {
    const path = listenPath();
    const log: string[] = [];
    const server = createIpcServer({
      listenPath: path,
      vault: createMockVault(),
      version: "0",
      proofLog: (m) => log.push(m),
    });
    servers.push(server);
    await server.start();
    const c = await LineClient.connect(path);
    const r = await c.call("session.prove", { clientNonce: toHex(newNonce()) });
    expect(r.error?.message).toBe("ERR_PROOF_UNAVAILABLE");
    expect(log).toEqual(["ipc proof: unavailable (no data directory)"]);
  });
});
