import { afterEach, describe, expect, test } from "bun:test";
import { generateBoxKeypair } from "./lan-crypto.ts";
import { LanServer } from "./lan-server.ts";
import type { LanPeerMatch } from "./lan-wire.ts";
import { connectV2, readV2Reply, sendV2Request } from "./testing/lan-v2.test-helpers.ts";
import { fakePairing } from "./testing/pairing-fakes.ts";

/**
 * A pairing removed while a session is open (`nimbus team revoke-peer`, `nimbus lan remove`, panic)
 * ends that session at its next record: the server re-checks the pairing store on every record and
 * dispatches nothing once the peer is gone.
 */

let server: LanServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

async function start(paired: { v: boolean; write: boolean; throws?: boolean }) {
  const host = generateBoxKeypair();
  const client = generateBoxKeypair();
  const messages: Array<{ method: string; peer: LanPeerMatch }> = [];
  const warnings: string[] = [];
  server = new LanServer({
    bind: "127.0.0.1",
    port: 0,
    hostKeypair: host,
    onMessage: async (method, _params, peer) => {
      messages.push({ method, peer });
      return { ok: true };
    },
    warn: (m) => warnings.push(m),
    isKnownPeer: (pubkey) => {
      if (paired.throws === true)
        throw new Error(`SQLITE_IOERR ${Buffer.from(pubkey).toString("hex")}`);
      return paired.v && Buffer.compare(Buffer.from(pubkey), Buffer.from(client.publicKey)) === 0
        ? { peerId: "peer:laptop", writeAllowed: paired.write, protoVersion: 2 }
        : null;
    },
    registerPeer: () => "peer:paired",
    rateLimit: { checkAllowed: () => true, recordFailure: () => {}, recordSuccess: () => {} },
    pairing: fakePairing(),
  });
  await server.start();
  const addr = server.listenAddr();
  if (addr === undefined) throw new Error("no listen address");
  return { port: addr.port, host, client, messages, warnings };
}

describe("LanServer: a pairing removed mid-session", () => {
  test("the next record closes the socket and reaches no handler", async () => {
    const paired = { v: true, write: false };
    const h = await start(paired);
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "federation.query", params: {} });
    expect(await readV2Reply(x)).toEqual({ id: 1, result: { ok: true } });
    expect(h.messages).toHaveLength(1);

    paired.v = false; // the owner revoked the peer on this machine
    sendV2Request(x, { id: 2, method: "federation.query", params: {} });
    expect(await x.conn.closed()).toBe(true);
    expect(h.messages).toHaveLength(1);
  });

  test("a write grant withdrawn mid-session is what the next record sees", async () => {
    const paired = { v: true, write: true };
    const h = await start(paired);
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "federation.query" });
    await readV2Reply(x);
    paired.write = false;
    sendV2Request(x, { id: 2, method: "federation.query" });
    await readV2Reply(x);
    expect(h.messages.map((m) => m.peer.writeAllowed)).toEqual([true, false]);
    x.conn.close();
  });
});

describe("LanServer: a pairing store that throws fails closed", () => {
  const rejections: unknown[] = [];
  const onRejection = (r: unknown): void => {
    rejections.push(r);
  };
  afterEach(() => {
    process.off("unhandledRejection", onRejection);
    rejections.length = 0;
  });

  test("at the handshake: socket closed, nothing dispatched, a keyless warning, no rejection", async () => {
    process.on("unhandledRejection", onRejection);
    const h = await start({ v: true, write: false, throws: true });
    await expect(connectV2(h.port, h.client, h.host.publicKey)).rejects.toThrow(/no message 2/);
    await Bun.sleep(20);
    expect(h.messages).toEqual([]);
    expect(h.warnings).toEqual([
      "[lan] the pairing store lookup failed (Error); the connection was closed",
    ]);
    expect(h.warnings.join("")).not.toContain(Buffer.from(h.client.publicKey).toString("hex"));
    expect(rejections).toEqual([]);
    expect(server?.listenAddr()).toBeDefined();
  });

  test("mid-session: the next record closes the socket and reaches no handler", async () => {
    process.on("unhandledRejection", onRejection);
    const paired = { v: true, write: false, throws: false };
    const h = await start(paired);
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "federation.query" });
    await readV2Reply(x);
    paired.throws = true;
    sendV2Request(x, { id: 2, method: "federation.query" });
    expect(await x.conn.closed()).toBe(true);
    await Bun.sleep(20);
    expect(h.messages).toHaveLength(1);
    expect(h.warnings).toHaveLength(1);
    expect(rejections).toEqual([]);
  });
});
