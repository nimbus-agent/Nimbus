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

async function start(paired: { v: boolean; write: boolean }) {
  const host = generateBoxKeypair();
  const client = generateBoxKeypair();
  const messages: Array<{ method: string; peer: LanPeerMatch }> = [];
  server = new LanServer({
    bind: "127.0.0.1",
    port: 0,
    hostKeypair: host,
    onMessage: async (method, _params, peer) => {
      messages.push({ method, peer });
      return { ok: true };
    },
    isKnownPeer: (pubkey) =>
      paired.v && Buffer.compare(Buffer.from(pubkey), Buffer.from(client.publicKey)) === 0
        ? { peerId: "peer:laptop", writeAllowed: paired.write, protoVersion: 2 }
        : null,
    registerPeer: () => "peer:paired",
    rateLimit: { checkAllowed: () => true, recordFailure: () => {}, recordSuccess: () => {} },
    pairing: fakePairing(),
  });
  await server.start();
  const addr = server.listenAddr();
  if (addr === undefined) throw new Error("no listen address");
  return { port: addr.port, host, client, messages };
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
