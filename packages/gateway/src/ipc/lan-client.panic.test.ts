import { afterEach, describe, expect, test } from "bun:test";
import { PanicLatch } from "../panic/panic-latch.ts";
import {
  bindOutboundPanicLatch,
  type LanLink,
  outboundPairHandshake,
  sendFederatedOverWire,
} from "./lan-client.ts";
import { type BoxKeypair, generateBoxKeypair } from "./lan-crypto.ts";
import { LanServer } from "./lan-server.ts";
import { startStub } from "./testing/lan-v2.test-helpers.ts";
import { fakePairing } from "./testing/pairing-fakes.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Bind `latch` as the outbound latch for one test; the binding is undone after it. */
function bind(latch: PanicLatch): PanicLatch {
  cleanups.push(bindOutboundPanicLatch(latch));
  return latch;
}

interface Peer {
  host: BoxKeypair;
  client: BoxKeypair;
  calls: string[];
}

async function newServer(
  answer: (method: string) => Promise<unknown> = (method) => Promise.resolve({ ok: method }),
): Promise<{ peer: Peer; port: number }> {
  const peer: Peer = { host: generateBoxKeypair(), client: generateBoxKeypair(), calls: [] };
  const server = new LanServer({
    bind: "127.0.0.1",
    port: 0,
    hostKeypair: peer.host,
    onMessage: (method) => {
      peer.calls.push(method);
      return answer(method);
    },
    isKnownPeer: () => ({ peerId: "peer:c", writeAllowed: false, protoVersion: 1 }),
    registerPeer: () => "peer:c",
    rateLimit: { checkAllowed: () => true, recordFailure: () => {}, recordSuccess: () => {} },
    pairing: fakePairing(),
  });
  await server.start();
  cleanups.push(() => server.stop());
  return { peer, port: (server.listenAddr() as { port: number }).port };
}

/** A latch that counts the calls it would end if it were tripped now. */
class CountingLatch extends PanicLatch {
  open = 0;
  override onTrip(end: () => void): () => void {
    this.open++;
    const off = super.onTrip(end);
    return () => {
      this.open--;
      off();
    };
  }
}

/** A raw listener that only counts the connections it accepts. */
function countingListener(): { port: number; opened: () => number } {
  let opened = 0;
  const l = Bun.listen<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open: (s) => {
        opened++;
        s.end();
      },
      data: () => {},
    },
  });
  cleanups.push(() => l.stop(true));
  return { port: l.port, opened: () => opened };
}

function call(peer: Peer, port: number, link: LanLink = { known: 2 }) {
  return sendFederatedOverWire({
    host: "127.0.0.1",
    port,
    selfKp: peer.client,
    peerPubkey: peer.host.publicKey,
    method: "federation.ping",
    params: {},
    answerTimeoutMs: 2000,
    link,
  });
}

describe("outbound LAN client under the panic latch", () => {
  test("an untripped bound latch lets a federation call through", async () => {
    bind(new PanicLatch());
    const { peer, port } = await newServer();
    expect(await call(peer, port)).toEqual({ ok: "federation.ping" });
  });

  test("a tripped latch refuses a federation call before any socket opens", async () => {
    bind(new PanicLatch()).trip();
    const l = countingListener();
    const peer = { host: generateBoxKeypair(), client: generateBoxKeypair(), calls: [] };
    await expect(call(peer, l.port)).rejects.toThrow("panic_latched");
    await Bun.sleep(30);
    expect(l.opened()).toBe(0);
  });

  test("a latch tripped mid-handshake sends no request", async () => {
    const latch = bind(new PanicLatch());
    const { peer, port } = await newServer();
    // `onNegotiated` runs once message 2 arrived and before the request is sealed.
    const link: LanLink = { known: 1, onNegotiated: () => latch.trip() };
    await expect(call(peer, port, link)).rejects.toThrow("panic_latched");
    await Bun.sleep(30);
    expect(peer.calls).toEqual([]);
  });

  test("a latch tripped while a colleague is deciding ends the call at once", async () => {
    const latch = bind(new PanicLatch());
    const asked = Promise.withResolvers<void>();
    const { peer, port } = await newServer(async () => {
      asked.resolve();
      await Bun.sleep(1500);
      return { ok: "too late" };
    });
    const started = Date.now();
    const answer = call(peer, port);
    await asked.promise;
    latch.trip();
    await expect(answer).rejects.toThrow("panic_latched");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("a latch tripped while the handshake is unanswered ends the call at once", async () => {
    const latch = bind(new PanicLatch());
    const reached = Promise.withResolvers<void>();
    const silent = startStub(() => reached.resolve());
    cleanups.push(() => silent.stop());
    const peer = { host: generateBoxKeypair(), client: generateBoxKeypair(), calls: [] };
    const started = Date.now();
    const answer = call(peer, silent.port);
    await reached.promise;
    latch.trip();
    await expect(answer).rejects.toThrow("panic_latched");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("a finished call, answered or failed, leaves nothing behind for the latch to end", async () => {
    const latch = new CountingLatch();
    bind(latch);
    const { peer, port } = await newServer();
    await call(peer, port);
    expect(latch.open).toBe(0);
    const refused = countingListener();
    await expect(call(peer, refused.port)).rejects.toThrow();
    expect(latch.open).toBe(0);
  });

  test("a tripped latch refuses an outbound pairing before any socket opens", async () => {
    bind(new PanicLatch()).trip();
    const l = countingListener();
    await expect(
      outboundPairHandshake(
        "127.0.0.1",
        l.port,
        "abcdefghijkmnopqrstu",
        generateBoxKeypair(),
        2000,
      ),
    ).rejects.toThrow("panic_latched");
    await Bun.sleep(30);
    expect(l.opened()).toBe(0);
  });

  test("unbinding restores the unlatched default", async () => {
    const latch = new PanicLatch();
    latch.trip();
    bindOutboundPanicLatch(latch)();
    const { peer, port } = await newServer();
    expect(await call(peer, port)).toEqual({ ok: "federation.ping" });
  });
});
