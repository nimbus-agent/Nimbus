import { describe, expect, test } from "bun:test";
import { generateBoxKeypair } from "./lan-crypto.ts";
import { createInitiatorHandshake, REKEY_EVERY_RECORDS } from "./lan-session.ts";
import { setupLanServerV2Tests } from "./testing/lan-server.v2.test-helpers.ts";
import {
  connectRaw,
  connectV2,
  readV2Reply,
  sendV2Request,
} from "./testing/lan-v2.test-helpers.ts";

const { start } = setupLanServerV2Tests();

describe("LanServer v2 - the handshake", () => {
  test("a known peer completes IK, sends a request and gets the reply; the ratchet is written once", async () => {
    const h = await start();
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 7, method: "federation.ping", params: { a: 1 } });
    const reply = await readV2Reply(x);
    expect(reply).toEqual({ id: 7, result: { echoed: "federation.ping" } });
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]?.params).toEqual({ a: 1 });
    // The store said 1; after the handshake the session's match says 2 and the ratchet was written.
    expect(h.messages[0]?.peer).toEqual({
      peerId: "peer:test",
      writeAllowed: false,
      protoVersion: 2,
    });
    expect(h.negotiated).toHaveLength(1);
    expect(h.negotiated[0]).toEqual(h.client.publicKey);
    expect(h.failures).toEqual([]);
    x.conn.close();
  });

  test("a peer already at protocol 2 is not written again, and the match is passed as the store gave it", async () => {
    const h = await start({ protoVersion: 2 });
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "federation.ping" });
    await readV2Reply(x);
    expect(h.negotiated).toEqual([]);
    expect(h.messages[0]?.peer.protoVersion).toBe(2);
    x.conn.close();
  });

  test("several requests on one session, and a request larger than one record, round-trip", async () => {
    const big = "x".repeat(200_000);
    const h = await start({ reply: { big } });
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "federation.ping", params: { big } });
    expect((await readV2Reply(x)).result).toEqual({ big });
    sendV2Request(x, { id: 2, method: "federation.ping", params: {} });
    expect((await readV2Reply(x)).id).toBe(2);
    expect((h.messages[0]?.params as { big: string } | undefined)?.big).toHaveLength(200_000);
    x.conn.close();
  });

  test("a paired computer is not told who a ticket is assigned to", async () => {
    const h = await start({
      reply: { items: [{ rawMeta: { key: "S-1", assignee_ids: ["a1"] } }] },
    });
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "federation.ping" });
    expect((await readV2Reply(x)).result).toEqual({ items: [{ rawMeta: { key: "S-1" } }] });
    x.conn.close();
  });

  test("a locked-out address gets no bytes, no lookup and no failure count", async () => {
    const h = await start({ allowed: false });
    // A perfectly valid first frame: the limiter says no before it is even opened.
    const x = await connectV2(h.port, h.client, h.host.publicKey).catch(() => undefined);
    expect(x).toBeUndefined();
    expect(h.lookups).toEqual([]);
    expect(h.failures).toEqual([]);
  });

  test("a message 1 that does not open: closed, no reply, one failure", async () => {
    const h = await start();
    const conn = await connectRaw(h.port);
    const hs = createInitiatorHandshake({
      s: h.client,
      rs: h.host.publicKey,
    });
    const bad = hs.firstFrameBody.slice();
    bad[60] = (bad[60] as number) ^ 1;
    conn.writeFrame(bad);
    expect(await conn.closed()).toBe(true);
    expect(conn.received()).toHaveLength(0);
    expect(h.failures).toHaveLength(1);
    expect(h.lookups).toEqual([]);
  });

  test("a message 1 encrypted to a stale pinned key looks the same: closed, no reply, counted", async () => {
    const h = await start();
    const conn = await connectRaw(h.port);
    const hs = createInitiatorHandshake({ s: h.client, rs: generateBoxKeypair().publicKey });
    conn.writeFrame(hs.firstFrameBody);
    expect(await conn.closed()).toBe(true);
    expect(conn.received()).toHaveLength(0);
    expect(h.failures).toHaveLength(1);
  });

  test("an unknown initiator: closed, no reply, counted, and no ratchet write", async () => {
    const h = await start({ known: false });
    const conn = await connectRaw(h.port);
    const hs = createInitiatorHandshake({ s: generateBoxKeypair(), rs: h.host.publicKey });
    conn.writeFrame(hs.firstFrameBody);
    expect(await conn.closed()).toBe(true);
    expect(conn.received()).toHaveLength(0);
    expect(h.failures).toHaveLength(1);
    expect(h.lookups).toHaveLength(1);
    expect(h.negotiated).toEqual([]);
  });

  test("a ratchet write that fails refuses the session before message 2", async () => {
    const h = await start({
      onPeerNegotiated: () => {
        throw new Error("disk full");
      },
    });
    const conn = await connectRaw(h.port);
    conn.writeFrame(createInitiatorHandshake({ s: h.client, rs: h.host.publicKey }).firstFrameBody);
    expect(await conn.closed()).toBe(true);
    expect(conn.received()).toHaveLength(0);
  });
});

describe("LanServer v2 - replay (FS-A2, server half)", () => {
  test("a replayed message 1 draws a fresh message 2; the replayed request record never executes", async () => {
    const h = await start();
    // Record a whole session.
    const first = await connectV2(h.port, h.client, h.host.publicKey);
    const recordedRecords = sendV2Request(first, { id: 1, method: "federation.ping" });
    await readV2Reply(first);
    first.conn.close();
    expect(h.messages).toHaveLength(1);
    const failuresBefore = h.failures.length;

    // Replay message 1 and then the recorded request record on a new connection.
    const conn = await connectRaw(h.port);
    conn.writeFrame(first.firstFrameBody);
    const message2 = await conn.nextFrame();
    expect(message2).toBeDefined(); // the server CAN open message 1 and answers
    expect(Buffer.from(message2 as Uint8Array).equals(Buffer.from(first.message2))).toBe(false);
    for (const r of recordedRecords) conn.writeFrame(r);
    expect(await conn.closed()).toBe(true);
    expect(conn.received()).toHaveLength(4 + (message2 as Uint8Array).length); // zero further bytes
    expect(h.messages).toHaveLength(1); // onMessage NOT called again
    expect(h.failures).toHaveLength(failuresBefore + 1); // D-FS-14
  });
});

describe("LanServer v2 - the method denylist still runs before onMessage", () => {
  test("a forbidden method and an ungranted write are refused with the v1 error codes", async () => {
    const h = await start();
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "vault.list" });
    expect((await readV2Reply(x)).error?.message).toMatch(/ERR_METHOD_NOT_ALLOWED/);
    sendV2Request(x, { id: 2, method: "engine.ask" });
    expect((await readV2Reply(x)).error?.message).toMatch(/ERR_LAN_WRITE_FORBIDDEN/);
    expect(h.messages).toHaveLength(0);
    x.conn.close();
  });

  test("an onMessage that throws a plain error is reported with its code, one that throws a string as ERR_INTERNAL", async () => {
    let n = 0;
    const h = await start({
      onMessage: async () => {
        n += 1;
        if (n === 1) throw Object.assign(new Error("nope"), { code: "ERR_X" });
        throw "plain";
      },
    });
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "federation.ping" });
    expect((await readV2Reply(x)).error).toEqual({ code: "ERR_X", message: "nope" });
    sendV2Request(x, { id: 2, method: "federation.ping" });
    expect((await readV2Reply(x)).error).toEqual({ code: "ERR_INTERNAL", message: "plain" });
    x.conn.close();
  });

  test("a reply over 4 MiB becomes a fixed error reply instead of killing the session", async () => {
    const h = await start({ reply: { blob: "y".repeat(5 * 1024 * 1024) } });
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 9, method: "federation.ping" });
    const reply = await readV2Reply(x);
    expect(reply.id).toBe(9);
    expect(reply.error?.code).toBe("ERR_REPLY_TOO_LARGE");
    sendV2Request(x, { id: 10, method: "federation.ping" });
    // The next reply is over the cap too, but the session is alive.
    expect((await readV2Reply(x)).id).toBe(10);
    x.conn.close();
  });

  test("a request that is not JSON, or has no method, ends the session", async () => {
    const h = await start();
    const a = await connectV2(h.port, h.client, h.host.publicKey);
    for (const r of a.session.sealMessage(new TextEncoder().encode("not json")))
      a.conn.writeFrame(r);
    expect(await a.conn.closed()).toBe(true);
    const b = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(b, { id: 1 });
    expect(await b.conn.closed()).toBe(true);
    expect(h.messages).toHaveLength(0);
  });
});

describe("LanServer - a malformed but authenticated request cannot take the gateway down", () => {
  test("JSON null, a number, a string and an array end a v2 session; the server keeps serving", async () => {
    const h = await start();
    for (const text of ["null", "3", '"str"', "[]", "true"]) {
      const x = await connectV2(h.port, h.client, h.host.publicKey);
      for (const r of x.session.sealMessage(new TextEncoder().encode(text))) x.conn.writeFrame(r);
      expect(await x.conn.closed()).toBe(true);
    }
    expect(h.messages).toHaveLength(0);
    const ok = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(ok, { id: 1, method: "federation.ping" });
    expect((await readV2Reply(ok)).id).toBe(1);
    ok.conn.close();
  });
});

describe("LanServer - requests on one connection are answered one at a time, in order", () => {
  test("a second request in a later chunk does not start until the first finished", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const order: string[] = [];
    const h = await start({
      onMessage: async (_m, params) => {
        const id = (params as { id: number }).id;
        order.push(`start ${String(id)}`);
        if (id === 1) await gate;
        order.push(`end ${String(id)}`);
        return { id };
      },
    });
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    sendV2Request(x, { id: 1, method: "federation.ping", params: { id: 1 } });
    // Wait until request 1 is actually inside the handler (polled, not a fixed delay) ...
    for (let i = 0; i < 200 && !order.includes("start 1"); i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["start 1"]);
    sendV2Request(x, { id: 2, method: "federation.ping", params: { id: 2 } });
    // ... then give request 2 ample time to cross loopback and be read while request 1 is still held.
    await new Promise((r) => setTimeout(r, 400));
    expect(order).toEqual(["start 1"]); // request 2 is buffered, not dispatched
    release();
    expect((await readV2Reply(x)).id).toBe(1);
    expect((await readV2Reply(x)).id).toBe(2);
    expect(order).toEqual(["start 1", "end 1", "start 2", "end 2"]);
    x.conn.close();
  });
});

describe("LanServer v2 - rekey on the server side", () => {
  test("more than 1,024 requests on one session keep working", async () => {
    const h = await start();
    const x = await connectV2(h.port, h.client, h.host.publicKey);
    for (let i = 1; i <= REKEY_EVERY_RECORDS + 20; i++) {
      sendV2Request(x, { id: i, method: "federation.ping" });
      expect((await readV2Reply(x)).id).toBe(i);
    }
    x.conn.close();
  }, 30_000);
});
