/**
 * Shared by `server-connections.test.ts`: an NDJSON line client over a real socket, and the
 * small async helpers its tests use. Moved here when I62 (IPC secrets S4) added a proof step,
 * because that file sits at its file-size baseline.
 */
import net from "node:net";
import { join } from "node:path";

import { proofKeyFileName } from "../proof/ipc-proof-crypto.ts";
import { proveConnection } from "./prove-connection.test-helpers.ts";

/** Every socket a LineClient opened; the test's afterEach destroys them. */
export const openSockets: net.Socket[] = [];

export function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve: (value) => resolve(value) };
}

/** An NDJSON client over `node:net` (unix socket or named pipe alike). */
export class LineClient {
  private buffer = "";
  private readonly received: Array<Record<string, unknown>> = [];
  private readonly waiters: Array<() => void> = [];

  private constructor(readonly socket: net.Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      let nl = this.buffer.indexOf("\n");
      while (nl >= 0) {
        this.received.push(JSON.parse(this.buffer.slice(0, nl)) as Record<string, unknown>);
        this.buffer = this.buffer.slice(nl + 1);
        nl = this.buffer.indexOf("\n");
      }
      for (const wake of this.waiters.splice(0)) wake();
    });
  }

  static async connect(path: string): Promise<LineClient> {
    const socket = net.createConnection(path);
    openSockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
    return new LineClient(socket);
  }

  send(...messages: unknown[]): void {
    this.socket.write(messages.map((m) => `${JSON.stringify(m)}\n`).join(""));
  }

  /** Every message received so far that matches `pred` — never waits. */
  seen(pred: (m: Record<string, unknown>) => boolean): Array<Record<string, unknown>> {
    return this.received.filter(pred);
  }

  /** The first received message matching `pred`, waiting for it if it has not arrived yet. */
  async next(pred: (m: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    for (;;) {
      const hit = this.received.find(pred);
      if (hit !== undefined) return hit;
      await new Promise<void>((wake) => this.waiters.push(wake)); // NOSONAR S9382: waits for the next message; each wake depends on the previous one
    }
  }
}

export /** Proves the gateway on `client`'s connection (I62: vault.set is refused on an unproven one). */
async function proveLine(client: LineClient, listen: string, dataDir: string): Promise<void> {
  let n = 0;
  await proveConnection(
    async (method, params) => {
      const id = `proof-${String(++n)}`;
      client.send({ jsonrpc: "2.0", id, method, params });
      const reply = await client.next((m) => m["id"] === id);
      if (reply["error"] !== undefined) throw new Error(JSON.stringify(reply["error"]));
      return reply["result"];
    },
    join(dataDir, proofKeyFileName(listen, process.platform)),
  );
}

export /** Yields to the event loop until `check` holds; bounded, so a regression fails instead of hanging. */
async function eventually(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2_000; i++) {
    if (check()) return;
    await new Promise<void>((r) => setImmediate(r)); // NOSONAR S9382: a poll: each turn yields to the event loop before re-checking
  }
  throw new Error(`timed out waiting for ${what}`);
}
