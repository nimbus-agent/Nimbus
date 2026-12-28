import { describe, expect, test } from "bun:test";
import { createInitiatorHandshake, encodeFirstFrame, MAX_RECORD_FRAME } from "./lan-session.ts";
import { setupLanServerV2Tests } from "./testing/lan-server.v2.test-helpers.ts";
import {
  connectRaw,
  connectV2,
  readV2Reply,
  sendV2Request,
} from "./testing/lan-v2.test-helpers.ts";

const { start } = setupLanServerV2Tests();

/** A frame of the removed v1 wire: JSON, so its first byte is `{`. */
const oldWireFrame = (obj: object): Uint8Array => new TextEncoder().encode(JSON.stringify(obj));
const b64 = (k: Uint8Array): string => Buffer.from(k).toString("base64");

describe("LanServer - first byte picks the wire (D-FS-9)", () => {
  test("0x7B (the removed v1 wire) gets no reply, is counted, and names the address", async () => {
    const h = await start();
    const conn = await connectRaw(h.port);
    conn.writeFrame(oldWireFrame({ kind: "hello", client_pubkey: b64(h.client.publicKey) }));
    expect(await conn.closed()).toBe(true);
    expect(conn.received()).toHaveLength(0);
    expect(h.failures).toHaveLength(1);
    expect(h.oldWire).toEqual(["127.0.0.1"]);
  });

  test("a first byte that is neither { nor N closes with no reply and counts a failure, without naming an old peer", async () => {
    const h = await start();
    const conn = await connectRaw(h.port);
    conn.writeFrame(new Uint8Array([0x00, 1, 2, 3]));
    expect(await conn.closed()).toBe(true);
    expect(conn.received()).toHaveLength(0);
    expect(h.failures).toHaveLength(1);
    expect(h.oldWire).toEqual([]);
  });

  test("an empty first frame closes and counts", async () => {
    const h = await start();
    const conn = await connectRaw(h.port);
    conn.writeFrame(new Uint8Array(0));
    expect(await conn.closed()).toBe(true);
    expect(h.failures).toHaveLength(1);
  });

  test("an unknown version byte or pattern byte closes and counts", async () => {
    const h = await start();
    const body = createInitiatorHandshake({ s: h.client, rs: h.host.publicKey }).firstFrameBody;
    for (const [i, v] of [
      [2, 0x03],
      [3, 0x07],
    ] as const) {
      const conn = await connectRaw(h.port);
      const bad = body.slice();
      bad[i] = v;
      conn.writeFrame(bad);
      expect(await conn.closed()).toBe(true);
      expect(conn.received()).toHaveLength(0);
    }
    expect(h.failures).toHaveLength(2);
  });
});

describe("LanServer - the removed v1 wire (FS3)", () => {
  // Under every recorded protocol and with a pairing window open: there is no wire left to speak,
  // so a hello and a pair from any peer, known or not, get nothing back and consume nothing.
  test.each([
    ["a known peer recorded at 1", { protoVersion: 1 as const }],
    ["a known peer recorded at 2", { protoVersion: 2 as const }],
    ["an unknown peer", { known: false }],
  ])("a hello and a pair from %s get no reply, are counted, and are named", async (_who, over) => {
    const h = await start({ ...over, pairingOpen: true });
    const hello = await connectRaw(h.port);
    hello.writeFrame(oldWireFrame({ kind: "hello", client_pubkey: b64(h.client.publicKey) }));
    expect(await hello.closed()).toBe(true);
    expect(hello.received()).toHaveLength(0);
    const pair = await connectRaw(h.port);
    pair.writeFrame(
      oldWireFrame({ kind: "pair", client_pubkey: b64(h.client.publicKey), pairing_code: "C" }),
    );
    expect(await pair.closed()).toBe(true);
    expect(pair.received()).toHaveLength(0);
    expect(h.failures).toHaveLength(2);
    expect(h.oldWire).toHaveLength(2);
    expect(h.lookups).toEqual([]); // nothing about the sender was even looked up
    expect(h.messages).toEqual([]);
  });

  test("a refusal does not stop the same peer's v2 session", async () => {
    const h = await start();
    const old = await connectRaw(h.port);
    old.writeFrame(oldWireFrame({ kind: "hello", client_pubkey: b64(h.client.publicKey) }));
    expect(await old.closed()).toBe(true);
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "federation.ping" });
    expect((await readV2Reply(x)).result).toBeDefined();
    x.conn.close();
  });

  test("a refused socket parses nothing more: a second old frame in the same chunk is not counted", async () => {
    const h = await start();
    const one = oldWireFrame({ kind: "hello", client_pubkey: b64(h.client.publicKey) });
    const framed = new Uint8Array(4 + one.length);
    new DataView(framed.buffer).setUint32(0, one.length, false);
    framed.set(one, 4);
    const conn = await connectRaw(h.port);
    conn.write(new Uint8Array([...framed, ...framed]));
    expect(await conn.closed()).toBe(true);
    expect(h.oldWire).toHaveLength(1);
    expect(h.failures).toHaveLength(1);
  });
});

describe("LanServer - the handshake deadline (D-FS-11)", () => {
  test("a socket that connects and sends nothing is closed at the deadline and counted once", async () => {
    const h = await start({ handshakeDeadlineMs: 80 });
    const conn = await connectRaw(h.port);
    expect(await conn.closed(2000)).toBe(true);
    expect(h.failures).toHaveLength(1);
  });

  test("half of message 1 is closed at the deadline too", async () => {
    const h = await start({ handshakeDeadlineMs: 80 });
    const conn = await connectRaw(h.port);
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, 100, false);
    conn.write(header);
    conn.write(new Uint8Array([0x4e, 0x4c, 0x02]));
    expect(await conn.closed(2000)).toBe(true);
    expect(h.failures).toHaveLength(1);
  });

  test("a completed v2 session is not closed by the timer", async () => {
    const h = await start({ handshakeDeadlineMs: 80 });
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    await new Promise((r) => setTimeout(r, 300));
    expect(await x.conn.closed(50)).toBe(false);
    sendV2Request(x, { id: 1, method: "federation.ping" });
    expect((await readV2Reply(x)).id).toBe(1);
    expect(h.failures).toEqual([]);
    x.conn.close();
  });

  test("a socket already refused is not counted a second time by the timer", async () => {
    const h = await start({ handshakeDeadlineMs: 150 });
    const conn = await connectRaw(h.port);
    conn.writeFrame(new Uint8Array([0x00]));
    expect(await conn.closed()).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(h.failures).toHaveLength(1);
  });
});

describe("LanServer - frame caps", () => {
  test("a v2 record header over 65,535 bytes closes the session without a failure count", async () => {
    const h = await start();
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, MAX_RECORD_FRAME + 1, false);
    x.conn.write(header);
    expect(await x.conn.closed()).toBe(true);
    expect(h.failures).toEqual([]);
  });

  test("a first-frame header over 4,096 bytes closes and counts", async () => {
    const h = await start();
    const conn = await connectRaw(h.port);
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, 4097, false);
    conn.write(header);
    expect(await conn.closed()).toBe(true);
    expect(h.failures).toHaveLength(1);
  });

  test("a v2 handshake frame is limited to the first-frame cap before it is complete", async () => {
    const h = await start();
    const conn = await connectRaw(h.port);
    conn.writeFrame(encodeFirstFrame(new Uint8Array(5000)));
    expect(await conn.closed()).toBe(true);
    expect(h.failures).toHaveLength(1);
  });
});
