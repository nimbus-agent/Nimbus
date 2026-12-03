/**
 * The S1 handshake, for tests that drive a real IPC server socket with a secret-carrying method
 * (I62 refuses those on an unproven connection). One copy, so every such test proves the same way.
 */
import { readFileSync } from "node:fs";
import net from "node:net";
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
} from "../proof/ipc-proof-crypto.ts";

const NL = "\n";

/** Sends one request on the connection under test and resolves its RESULT (rejects on error). */
export type ProofCall = (method: string, params: unknown) => Promise<unknown>;

function field(result: unknown, name: string): unknown {
  return typeof result === "object" && result !== null
    ? (result as Record<string, unknown>)[name]
    : undefined;
}

/** Proves the gateway on this connection with the key file at `keyPath`, or throws. */
export async function proveConnection(call: ProofCall, keyPath: string): Promise<void> {
  const key = parseHex32(readFileSync(keyPath, "utf8"));
  if (key === undefined) throw new Error(`no usable proof key at ${keyPath}`);
  const cn = newNonce();
  const r1 = await call("session.prove", { clientNonce: toHex(cn) });
  const sn = parseHex32(field(r1, "serverNonce"));
  const sp = parseHex32(field(r1, "serverProof"));
  if (sn === undefined || sp === undefined) throw new Error("bad session.prove reply");
  if (!proofMatches(computeProof(key, PROOF_LABEL_SERVER, cn, sn), sp)) {
    throw new Error("the server proof did not match");
  }
  const r2 = await call("session.proveClient", {
    clientProof: toHex(computeProof(key, PROOF_LABEL_CLIENT, cn, sn)),
  });
  if (field(r2, "proven") !== true) throw new Error("session.proveClient did not prove");
}

/**
 * Opens one connection to `listenPath`, proves the gateway with the key the server keeps under
 * `dataDir`, sends `method`, and resolves the raw reply line. Bounded: 10 s.
 */
export function provenRpcOverSocket(
  listenPath: string,
  dataDir: string,
  method: string,
  params: unknown = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(listenPath);
    const waiting = new Map<number, (line: string) => void>();
    let buf = "";
    let nextId = 1;
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`no reply to ${method} within 10 s`));
    }, 10_000);
    const send = (m: string, p: unknown): Promise<string> => {
      const id = nextId++;
      const reply = new Promise<string>((r) => waiting.set(id, r));
      sock.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: m, params: p })}${NL}`);
      return reply;
    };
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      for (let nl = buf.indexOf(NL); nl >= 0; nl = buf.indexOf(NL)) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const id = (JSON.parse(line) as { id?: unknown }).id;
        if (typeof id === "number") waiting.get(id)?.(line);
      }
    });
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.on("connect", () => {
      const call: ProofCall = async (m, p) => {
        const r = JSON.parse(await send(m, p)) as { result?: unknown; error?: unknown };
        if (r.error !== undefined) throw new Error(JSON.stringify(r.error));
        return r.result;
      };
      proveConnection(call, join(dataDir, proofKeyFileName(listenPath, process.platform)))
        .then(() => send(method, params))
        .then((line) => {
          clearTimeout(timer);
          sock.end();
          resolve(line);
        })
        .catch((e: unknown) => {
          clearTimeout(timer);
          sock.destroy();
          reject(e);
        });
    });
  });
}

/** {@link proveConnection} over a test client whose `call` resolves results and rejects errors. */
export function proveClient(
  client: { call<T>(method: string, params: unknown): Promise<T> },
  socketPath: string,
  dataDir: string,
): Promise<void> {
  return proveConnection(
    (method, params) => client.call<unknown>(method, params),
    join(dataDir, proofKeyFileName(socketPath, process.platform)),
  );
}
