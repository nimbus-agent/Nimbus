import { afterEach, beforeEach, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NetSocketHandlers, NetSocketLike } from "../net-forward-host.ts";
import {
  type ForwardConnectionStats,
  type ForwardEntry,
  type ForwardHostOptions,
  startForwardHost,
} from "../net-forward-host.ts";
import type { SandboxPolicy } from "../sandbox-policy.ts";

export function policy(network: string[], over: Partial<SandboxPolicy> = {}): SandboxPolicy {
  return { id: "x", permissions: { network, filesystem: { read: [], write: [] } }, ...over };
}

/** A remote socket with hand-driven events, whose `write` takes as much as `accept` allows. */
export class FakeRemote implements NetSocketLike {
  received: Uint8Array[] = [];
  handlers: NetSocketHandlers | null = null;
  accept = Number.POSITIVE_INFINITY;
  writeResult: number | null = null;
  finCount = 0;
  closeCount = 0;
  pauseCount = 0;
  resumeCount = 0;

  write(data: Uint8Array): number {
    if (this.writeResult !== null) return this.writeResult;
    const n = Math.min(this.accept, data.length);
    if (n > 0) this.received.push(new Uint8Array(data.subarray(0, n)));
    return n;
  }
  shutdownWrite(): void {
    this.finCount += 1;
  }
  close(): void {
    this.closeCount += 1;
  }
  pause(): void {
    this.pauseCount += 1;
  }
  resume(): void {
    this.resumeCount += 1;
  }
  setHandlers(handlers: NetSocketHandlers): void {
    this.handlers = handlers;
  }
  text(): string {
    return Buffer.concat(this.received).toString("latin1");
  }
  byteCount(): number {
    return this.received.reduce((sum, c) => sum + c.length, 0);
  }
  /** Sends bytes from the remote host toward the child. */
  push(data: string | Uint8Array): void {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    this.handlers?.data(bytes);
  }
}

export type TestClient = {
  socket: Awaited<ReturnType<typeof Bun.connect<null>>>;
  bytes: () => Buffer;
  isClosed: () => boolean;
  sawEnd: () => boolean;
};

export async function openClient(socketPath: string, onDrain?: () => void): Promise<TestClient> {
  const chunks: Uint8Array[] = [];
  let closed = false;
  let ended = false;
  const socket = await Bun.connect<null>({
    unix: socketPath,
    allowHalfOpen: true,
    data: null,
    socket: {
      data(_s, chunk) {
        chunks.push(new Uint8Array(chunk));
      },
      drain() {
        onDrain?.();
      },
      end() {
        ended = true;
      },
      close() {
        closed = true;
      },
      error() {
        closed = true;
      },
    },
  });
  return {
    socket,
    bytes: () => Buffer.concat(chunks),
    isClosed: () => closed,
    sawEnd: () => ended,
  };
}

export async function waitFor(
  what: string,
  condition: () => boolean,
  timeoutMs = 45_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await Bun.sleep(2);
  }
}

export function tcpHeader(index: number): Uint8Array {
  return Uint8Array.from([0x54, index >> 8, index & 0xff]);
}

export function dnsQuery(name: string, qtype: number): Uint8Array {
  const labels = name.split(".").flatMap((l) => [l.length, ...Buffer.from(l, "latin1")]);
  return Uint8Array.from([
    0xbe,
    0xef,
    0x01,
    0x00,
    0,
    1,
    0,
    0,
    0,
    0,
    0,
    0,
    ...labels,
    0,
    0,
    qtype,
    0,
    1,
  ]);
}

export function dnsFrame(datagram: Uint8Array): Uint8Array {
  return Uint8Array.from([0x44, 0, 0, datagram.length >> 8, datagram.length & 0xff, ...datagram]);
}

export const TYPE_A = 1;

export type DnsReply = { rcode: number; address: string | null };

export function parseDnsReply(frame: Buffer): DnsReply {
  expect(frame.readUInt16BE(0)).toBe(frame.length - 2);
  const reply = frame.subarray(2);
  const rcode = (reply[3] ?? 0) & 0x0f;
  const answers = reply.readUInt16BE(6);
  return { rcode, address: answers === 0 ? null : [...reply.subarray(-4)].join(".") };
}

export const SLOW = 60_000;

export type Harness = {
  remotes: FakeRemote[];
  connects: [string, number][];
  resolves: string[];
  logs: string[];
  refused: string[];
  closed: { entry: ForwardEntry; stats: ForwardConnectionStats }[];
  client: (onDrain?: () => void) => Promise<TestClient>;
};

export async function dns(h: Harness, query: Uint8Array): Promise<DnsReply> {
  const c = await h.client();
  c.socket.write(dnsFrame(query));
  await waitFor("the DNS reply and close", c.isClosed);
  return parseDnsReply(c.bytes());
}

/** A connected relay: the client past its header, and the remote it reached. */
export async function relay(h: Harness, index = 0): Promise<{ c: TestClient; remote: FakeRemote }> {
  const before = h.remotes.length;
  const c = await h.client();
  c.socket.write(tcpHeader(index));
  await waitFor(
    "the relay",
    () => h.remotes[before]?.handlers !== null && h.remotes.length > before,
  );
  const remote = h.remotes[before];
  if (remote === undefined) throw new Error("no remote");
  return { c, remote };
}

/** The state and hooks each file's "startForwardHost" block starts with. Call it once, first in the block. */
export function setupStartForwardHost() {
  let dir: string;

  let socketPath: string;

  let stop: (() => void) | null;

  const clients: TestClient[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nfh-"));
    socketPath = join(dir, "s", "f.sock");
    stop = null;
  });

  afterEach(() => {
    for (const c of clients.splice(0)) c.socket.terminate();
    stop?.();
    rmSync(dir, { recursive: true, force: true });
  });

  const ENTRY: ForwardEntry = {
    host: "api.example.com",
    port: 8443,
    trust: "package",
    loopbackIp: "127.0.0.2",
  };

  function start(over: Partial<ForwardHostOptions> = {}): Harness {
    const h: Harness = {
      remotes: [],
      connects: [],
      resolves: [],
      logs: [],
      refused: [],
      closed: [],
      client: async (onDrain) => {
        const c = await openClient(socketPath, onDrain);
        clients.push(c);
        return c;
      },
    };
    const host = startForwardHost({
      socketPath,
      entries: [ENTRY],
      resolve: (name) => {
        h.resolves.push(name);
        return Promise.resolve(["93.184.216.34"]);
      },
      connect: (ip, port) => {
        h.connects.push([ip, port]);
        const remote = new FakeRemote();
        h.remotes.push(remote);
        return Promise.resolve(remote);
      },
      log: (line) => h.logs.push(line),
      onRefusedName: (name) => h.refused.push(name),
      onConnectionClosed: (entry, stats) => h.closed.push({ entry, stats }),
      ...over,
    });
    stop = () => host.close();
    return h;
  }

  return {
    get dir() {
      return dir;
    },
    get socketPath() {
      return socketPath;
    },
    get stop() {
      return stop;
    },
    ENTRY,
    start,
  };
}
