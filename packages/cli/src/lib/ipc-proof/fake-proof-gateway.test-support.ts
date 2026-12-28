/**
 * Test-only: a fake gateway on a real socket / named pipe that answers the proof handshake with a
 * given key, answers every other method with `{ ok: true }`, and records every byte it receives —
 * so a test can assert a secret never reached it.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  computeProof,
  newNonce,
  PROOF_LABEL_CLIENT,
  PROOF_LABEL_SERVER,
  parseHex32,
  proofKeyFileName,
  proofMatches,
  toHex,
} from "./proof-crypto.ts";

export interface FakeProofGateway {
  readonly socketPath: string;
  /** Where a client should read the key: `<dir>/ipc-proof-<id>.key`, written with `clientKey`. */
  readonly keyPath: string;
  /** Every byte received, all connections, in order. */
  received(): string;
  /** Methods received, in order. */
  methods(): string[];
  /** Resolves when some client connection closes. */
  closed(): Promise<void>;
  /** Overwrites the key file the client reads. */
  writeClientKey(key: Uint8Array): void;
  stop(): Promise<void>;
}

interface FakeRequest {
  id: unknown;
  method: string;
  params?: Record<string, unknown>;
}

type Reply = (body: Record<string, unknown>) => void;

type FakeProofOpts = Parameters<typeof startFakeProofGateway>[0];

/** Per-connection handler: answers one parsed request, keeping the pending challenge state. */
function makeMessageHandler(sock: net.Socket, opts: FakeProofOpts): (msg: FakeRequest) => void {
  let pending: { cn: Uint8Array; sn: Uint8Array } | undefined;
  const answerProve = (msg: FakeRequest, reply: Reply): void => {
    if (opts.proveSilent === true) return; // no answer at all
    if (opts.closeOnProve === true) {
      sock.destroy();
      return;
    }
    if (opts.proveError !== undefined) {
      reply({ error: { code: opts.proveErrorCode ?? -32000, message: opts.proveError } });
      return;
    }
    const cn = parseHex32(msg.params?.["clientNonce"]) ?? new Uint8Array(32);
    const sn = newNonce();
    pending = { cn, sn };
    reply({
      result: {
        serverNonce: toHex(sn),
        serverProof: toHex(computeProof(opts.serverKey, PROOF_LABEL_SERVER, cn, sn)),
      },
    });
  };
  const answerProveClient = (msg: FakeRequest, reply: Reply): void => {
    const got = parseHex32(msg.params?.["clientProof"]);
    const ok =
      pending !== undefined &&
      got !== undefined &&
      proofMatches(computeProof(opts.serverKey, PROOF_LABEL_CLIENT, pending.cn, pending.sn), got);
    if (ok && opts.proveClientResult !== undefined) {
      reply({ result: opts.proveClientResult });
      return;
    }
    reply(
      ok ? { result: { proven: true } } : { error: { code: -32000, message: "ERR_PROOF_REFUSED" } },
    );
    if (ok && opts.closeAfterProof === true) sock.end();
  };
  return (msg) => {
    const reply: Reply = (body) => {
      if (sock.writableEnded || sock.destroyed) return;
      sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body })}\n`);
    };
    if (opts.silentMethods?.includes(msg.method) === true) return;
    if (opts.unknownMethods?.includes(msg.method) === true) {
      reply({ error: { code: -32601, message: `Method not found: ${msg.method}` } });
    } else if (msg.method === "session.prove") answerProve(msg, reply);
    else if (msg.method === "session.proveClient") answerProveClient(msg, reply);
    else reply({ result: { ok: true } });
  };
}

export async function startFakeProofGateway(opts: {
  /** The key the fake proves with. */
  readonly serverKey: Uint8Array;
  /** The key written to the file a client reads (default: `serverKey`). */
  readonly clientKey?: Uint8Array;
  /** Answer `session.prove` with this JSON-RPC error message instead of a challenge. */
  readonly proveError?: string;
  /** The JSON-RPC code for `proveError` (default -32000). */
  readonly proveErrorCode?: number;
  /** Never answer `session.prove`. */
  readonly proveSilent?: boolean;
  /** Close the connection on receiving `session.prove`. */
  readonly closeOnProve?: boolean;
  /** Answer a good `session.proveClient` with this result instead of `{ proven: true }`. */
  readonly proveClientResult?: unknown;
  /** Close the connection right after a successful `session.proveClient`. */
  readonly closeAfterProof?: boolean;
  /** Methods answered "Method not found" (-32601), as an older gateway does. */
  readonly unknownMethods?: readonly string[];
  /** Methods never answered. */
  readonly silentMethods?: readonly string[];
}): Promise<FakeProofGateway> {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-fake-proof-"));
  const socketPath =
    process.platform === "win32"
      ? String.raw`\\.\pipe\nimbus-fake-proof-` + randomUUID()
      : join(dir, "g.sock");
  const keyPath = join(dir, proofKeyFileName(socketPath, process.platform));
  writeFileSync(keyPath, toHex(opts.clientKey ?? opts.serverKey));
  let raw = "";
  const methods: string[] = [];
  const closeWaiters: Array<() => void> = [];
  const sockets = new Set<net.Socket>();

  const server = net.createServer((sock) => {
    sockets.add(sock);
    let buf = "";
    sock.setEncoding("utf8");
    // A client may write between our `end()` and its FIN arriving; that is not a test failure.
    sock.on("error", () => undefined);
    sock.on("close", () => {
      sockets.delete(sock);
      for (const w of closeWaiters.splice(0)) w();
    });
    const handle = makeMessageHandler(sock, opts);
    sock.on("data", (chunk: string) => {
      raw += chunk;
      buf += chunk;
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const msg = JSON.parse(buf.slice(0, nl)) as FakeRequest;
        buf = buf.slice(nl + 1);
        methods.push(msg.method);
        handle(msg);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));

  return {
    socketPath,
    keyPath,
    received: () => raw,
    methods: () => [...methods],
    closed: () => new Promise((resolve) => closeWaiters.push(resolve)),
    writeClientKey: (key) => writeFileSync(keyPath, toHex(key)),
    stop: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
