import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generateBoxKeypair } from "../ipc/lan-crypto.ts";
import { LanServer } from "../ipc/lan-server.ts";
import { connectV2, readV2Reply, sendV2Request } from "../ipc/testing/lan-v2.test-helpers.ts";
import { fakePairing } from "../ipc/testing/pairing-fakes.ts";

/**
 * I56, the per-record pairing re-check (`nimbus panic` / `nimbus team revoke-peer`, 2026-12-21): a
 * LAN session's authorization is never only what its handshake found. `LanServer.handleV2Record`
 * looks the peer's static key up in the pairing store on EVERY record, before the record is opened
 * or anything dispatched; with the pairing gone (panic's `lan_pairings` step, `team.revokePeer`,
 * `nimbus lan remove`) the socket is ended and no handler runs. A failing lookup fails closed too.
 * Fuller cases: `ipc/lan-server.revoke.test.ts`.
 */

let server: LanServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

async function pairedSession(paired: { v: boolean }) {
  const host = generateBoxKeypair();
  const client = generateBoxKeypair();
  const dispatched: string[] = [];
  server = new LanServer({
    bind: "127.0.0.1",
    port: 0,
    hostKeypair: host,
    onMessage: async (method) => {
      dispatched.push(method);
      return { ok: true };
    },
    isKnownPeer: (pubkey) =>
      paired.v && Buffer.compare(Buffer.from(pubkey), Buffer.from(client.publicKey)) === 0
        ? { peerId: "peer:suspect", writeAllowed: false, protoVersion: 2 }
        : null,
    registerPeer: () => "peer:paired",
    rateLimit: { checkAllowed: () => true, recordFailure: () => {}, recordSuccess: () => {} },
    pairing: fakePairing(),
  });
  await server.start();
  const addr = server.listenAddr();
  if (addr === undefined) throw new Error("no listen address");
  const x = await connectV2(addr.port, client, host.publicKey);
  return { x, dispatched };
}

describe("I56: a LAN record is served only while its peer is still paired", () => {
  test("positive control: a paired peer's records are served on one session", async () => {
    const { x, dispatched } = await pairedSession({ v: true });
    sendV2Request(x, { id: 1, method: "federation.query", params: {} });
    expect(await readV2Reply(x)).toEqual({ id: 1, result: { ok: true } });
    sendV2Request(x, { id: 2, method: "federation.query", params: {} });
    expect(await readV2Reply(x)).toEqual({ id: 2, result: { ok: true } });
    expect(dispatched).toEqual(["federation.query", "federation.query"]);
    x.conn.close();
  });

  test("the pairing removed mid-session: the next record ends the socket, nothing dispatched", async () => {
    const paired = { v: true };
    const { x, dispatched } = await pairedSession(paired);
    sendV2Request(x, { id: 1, method: "federation.query", params: {} });
    await readV2Reply(x);
    paired.v = false;
    sendV2Request(x, { id: 2, method: "federation.query", params: {} });
    expect(await x.conn.closed()).toBe(true);
    expect(dispatched).toHaveLength(1);
  });

  test("wiring: handleV2Record looks the peer up before it opens the record", () => {
    const src = readFileSync(join(import.meta.dir, "..", "ipc", "lan-server.ts"), "utf8");
    const body = src.slice(src.indexOf("private async handleV2Record("));
    const lookup = body.indexOf("this.lookupPeer(remoteStatic)");
    const open = body.indexOf("session.openRecord(record)");
    expect(lookup).toBeGreaterThan(0);
    expect(open).toBeGreaterThan(lookup);
  });
});
