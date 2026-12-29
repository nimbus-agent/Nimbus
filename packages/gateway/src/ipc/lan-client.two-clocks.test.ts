import { afterEach, describe, expect, test } from "bun:test";
import { sendFederatedOverWire } from "./lan-client.ts";
import { generateBoxKeypair } from "./lan-crypto.ts";
import { openResponderHandshake, type Session } from "./lan-session.ts";
import { type StubServer, startStub } from "./testing/lan-v2.test-helpers.ts";

/**
 * A colleague's gateway proves who it is at once, but the person behind it may take minutes to answer.
 * So the handshake and the answer have a limit each, and the answer's clock starts after the handshake.
 */
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const host = generateBoxKeypair();
const client = generateBoxKeypair();

/** A colleague's gateway that sends message 2 and the answer after the given delays, or never. */
function slowPeer(delays: { message2?: number; answer?: number | "never" }): StubServer {
  let session: Session | undefined;
  const server = startStub((frame, socket) => {
    if (session === undefined) {
      const accepted = openResponderHandshake(frame, { s: host }).accept();
      session = accepted.session;
      setTimeout(() => socket.write(accepted.message2), delays.message2 ?? 0);
      return;
    }
    const open = session;
    if (open.openRecord(frame) === undefined || delays.answer === "never") return;
    setTimeout(() => {
      const answer = new TextEncoder().encode(JSON.stringify({ id: 1, result: { ok: true } }));
      for (const record of open.sealMessage(answer)) socket.write(record);
    }, delays.answer ?? 0);
  });
  cleanups.push(() => server.stop());
  return server;
}

function call(port: number, limits: { handshakeTimeoutMs: number; answerTimeoutMs: number }) {
  return sendFederatedOverWire({
    host: "127.0.0.1",
    port,
    selfKp: client,
    peerPubkey: host.publicKey,
    method: "federation.query",
    params: {},
    link: { known: 2 },
    ...limits,
  });
}

describe("sendFederatedOverWire - one limit for the handshake, one for the answer", () => {
  test("an answer that comes after the handshake limit still arrives", async () => {
    const peer = slowPeer({ answer: 900 });
    const out = await call(peer.port, { handshakeTimeoutMs: 600, answerTimeoutMs: 20_000 });
    expect(out).toEqual({ ok: true });
  });

  test("the answer's clock starts when the handshake is done, not when the call starts", async () => {
    const peer = slowPeer({ message2: 900 });
    const out = await call(peer.port, { handshakeTimeoutMs: 20_000, answerTimeoutMs: 600 });
    expect(out).toEqual({ ok: true });
  });

  test("an offline or old colleague is noticed within the handshake limit, however long an answer may take", async () => {
    const silent = startStub(() => {});
    cleanups.push(() => silent.stop());
    const started = Date.now();
    await expect(
      call(silent.port, { handshakeTimeoutMs: 100, answerTimeoutMs: 600_000 }),
    ).rejects.toThrow("lan-client: handshake timeout");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("a colleague who never answers is given up after the answer's limit, and the socket is closed", async () => {
    const peer = slowPeer({ answer: "never" });
    const started = Date.now();
    await expect(
      call(peer.port, { handshakeTimeoutMs: 20_000, answerTimeoutMs: 150 }),
    ).rejects.toThrow("lan-client: rpc timeout");
    expect(Date.now() - started).toBeLessThan(3000);
    await Bun.sleep(100);
    expect(peer.closedByClient()).toBe(1);
  });
});
