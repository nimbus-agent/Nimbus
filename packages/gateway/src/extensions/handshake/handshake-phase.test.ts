import { describe, expect, test } from "bun:test";

import {
  type HandshakePhaseIo,
  type HandshakePhaseResult,
  runHandshakePhase,
} from "./handshake-phase.ts";
import { HELD_STDIN_MAX_BYTES } from "./handshake-protocol.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const HELLO = '{"nimbus":"hello","contractVersions":["1"]}';
const OPTS = { declared: ["1"], local: ["1"], timeoutMs: 50 } as const;

type Deferred = { promise: Promise<void>; fire: () => void };
function deferred(): Deferred {
  let fire = (): void => {};
  const promise = new Promise<void>((r) => {
    fire = r;
  });
  return { promise, fire };
}

/** A fake io that records every call in order and lets the test push bytes into either listener. */
function fakeIo(opts: { writeThrows?: boolean } = {}) {
  const log: string[] = [];
  let childCb: ((b: Uint8Array) => void) | undefined;
  let parentCb: ((b: Uint8Array) => void) | undefined;
  const childEnded = deferred();
  const parentEnded = deferred();
  const stop = deferred();
  const io: HandshakePhaseIo = {
    writeChild(b) {
      log.push(`write:${dec.decode(b)}`);
      if (opts.writeThrows === true) {
        throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      }
    },
    onChildData(cb) {
      log.push("subscribe:child");
      childCb = cb;
      return () => {
        log.push("unsubscribe:child");
        childCb = undefined;
      };
    },
    onParentData(cb) {
      log.push("subscribe:parent");
      parentCb = cb;
      return () => {
        log.push("unsubscribe:parent");
        parentCb = undefined;
      };
    },
    childEnded: childEnded.promise,
    parentEnded: parentEnded.promise,
    stopRequested: stop.promise,
  };
  return {
    io,
    log,
    child: (s: string | Uint8Array) => childCb?.(typeof s === "string" ? enc.encode(s) : s),
    parent: (s: string | Uint8Array) => parentCb?.(typeof s === "string" ? enc.encode(s) : s),
    endChild: childEnded.fire,
    endParent: parentEnded.fire,
    requestStop: stop.fire,
    /** The raw callbacks as captured, even after the phase dropped them. */
    rawChild: () => childCb,
  };
}

function refusal(r: HandshakePhaseResult): string | undefined {
  return r.outcome.ok ? undefined : r.outcome.reason;
}

describe("runHandshakePhase", () => {
  test("writes the gateway hello before subscribing to child data", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, OPTS);
    f.child(`${HELLO}\n`);
    const r = await p;
    expect(r.outcome).toEqual({ ok: true, version: "1" });
    expect(f.log[0]).toBe(`write:${HELLO}\n`);
    expect(f.log.indexOf("subscribe:child")).toBeGreaterThan(0);
  });

  test("success returns the raw bytes after the hello's newline as childRest", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, OPTS);
    // Split across two chunks, with a partial frame and half a UTF-8 sequence after the LF.
    f.child(HELLO.slice(0, 10));
    const tail = Uint8Array.from([
      ...enc.encode(`${HELLO.slice(10)}\n{"id":1}\n{"par`),
      0xe2,
      0x82,
    ]);
    f.child(tail);
    const r = await p;
    expect(r.outcome.ok).toBe(true);
    expect([...r.childRest]).toEqual([...enc.encode('{"id":1}\n{"par'), 0xe2, 0x82]);
  });

  test("parent data arriving first is held and returned in order", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, OPTS);
    f.parent('{"jsonrpc":"2.0","id":1}\n');
    f.parent('{"jsonrpc":"2.0","id":2}\n');
    f.child(`${HELLO}\n`);
    const r = await p;
    expect(dec.decode(r.heldParentIn)).toBe('{"jsonrpc":"2.0","id":1}\n{"jsonrpc":"2.0","id":2}\n');
  });

  test("a held chunk is copied, so a reused source buffer cannot change it", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, OPTS);
    const buf = enc.encode("abc");
    f.parent(buf);
    buf.fill(0x7a);
    f.child(`${HELLO}\n`);
    expect(dec.decode((await p).heldParentIn)).toBe("abc");
  });

  test("a hello refusal is returned with its token and no childRest", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, OPTS);
    f.child("Welcome!\nmore");
    const r = await p;
    expect(refusal(r)).toBe("not-json");
    expect(r.childRest).toHaveLength(0);
  });

  test("a hello line over the cap is refused not-json before its newline", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, OPTS);
    f.child(new Uint8Array(1_048_577).fill(0x61));
    expect(refusal(await p)).toBe("not-json");
  });

  test("a stream of nothing but newlines past the cap is refused not-json", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, OPTS);
    // In small chunks, as a pipe delivers them: each is scanned once, none is retained.
    for (let i = 0; i < 257; i++) f.child(new Uint8Array(4096).fill(0x0a));
    expect(refusal(await p)).toBe("not-json");
  });

  test("a declaration mismatch is refused", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, { ...OPTS, declared: ["2"] });
    f.child(`${HELLO}\n`);
    expect(refusal(await p)).toBe("declaration-mismatch");
  });

  test("child end before a line refuses no-common-version", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, { ...OPTS, timeoutMs: 60_000 });
    f.child(HELLO); // no newline: still not a line
    f.endChild();
    const r = await p;
    expect(refusal(r)).toBe("no-common-version");
    // The child ended it: the gateway is still waiting on the start, so the reason file is wanted.
    expect(r.abandoned).toBe(false);
  });

  test("parent end before a line refuses at once", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, { ...OPTS, timeoutMs: 60_000 });
    f.endParent();
    const r = await p;
    expect(refusal(r)).toBe("no-common-version");
    expect(r.abandoned).toBe(true);
  });

  test("a stop request before a line refuses at once", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, { ...OPTS, timeoutMs: 60_000 });
    f.requestStop();
    const r = await p;
    expect(refusal(r)).toBe("no-common-version");
    expect(r.abandoned).toBe(true);
  });

  test("the timeout refuses no-common-version", async () => {
    const f = fakeIo();
    const started = performance.now();
    const r = await runHandshakePhase(f.io, OPTS);
    expect(refusal(r)).toBe("no-common-version");
    expect(r.abandoned).toBe(false);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("an EPIPE thrown by writeChild refuses no-common-version and nothing escapes", async () => {
    const f = fakeIo({ writeThrows: true });
    const r = await runHandshakePhase(f.io, { ...OPTS, timeoutMs: 60_000 });
    expect(refusal(r)).toBe("no-common-version");
    // Nothing was subscribed, so there is nothing left listening.
    expect(f.log).toEqual([`write:${HELLO}\n`]);
  });

  test("a held-stdin overflow refuses", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, { ...OPTS, timeoutMs: 60_000 });
    f.parent(new Uint8Array(HELD_STDIN_MAX_BYTES)); // exactly at the cap: still held
    f.parent(new Uint8Array(1)); // one past it
    const r = await p;
    expect(refusal(r)).toBe("no-common-version");
  });

  test("both listeners are unsubscribed before the result resolves", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, OPTS);
    const cb = f.rawChild();
    f.child(`${HELLO}\n`);
    // Unsubscribed inside the deciding callback, synchronously — before any await.
    expect(f.log.slice(-2).sort()).toEqual(["unsubscribe:child", "unsubscribe:parent"]);
    const r = await p;
    // A callback that still fires late (a source that ignored the unsubscribe) changes nothing.
    cb?.(enc.encode("late\n"));
    expect(r.childRest).toHaveLength(0);
  });

  test("data after resolution is never seen", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, OPTS);
    f.child(`${HELLO}\n`);
    const r = await p;
    f.parent("after\n");
    f.child("after\n");
    expect(r.heldParentIn).toHaveLength(0);
    expect(r.childRest).toHaveLength(0);
  });

  test("an end after a decision does not change the result", async () => {
    const f = fakeIo();
    const p = runHandshakePhase(f.io, OPTS);
    f.child(`${HELLO}\n`);
    f.endChild();
    f.endParent();
    f.requestStop();
    expect((await p).outcome).toEqual({ ok: true, version: "1" });
  });

  test("a source that delivers on subscribe is still unsubscribed", async () => {
    const log: string[] = [];
    const never = new Promise<void>(() => {});
    const io: HandshakePhaseIo = {
      writeChild() {},
      onChildData(cb) {
        cb(enc.encode(`${HELLO}\n`));
        return () => log.push("unsubscribe:child");
      },
      onParentData() {
        return () => log.push("unsubscribe:parent");
      },
      childEnded: never,
      parentEnded: never,
      stopRequested: never,
    };
    const r = await runHandshakePhase(io, OPTS);
    expect(r.outcome.ok).toBe(true);
    expect(log.sort()).toEqual(["unsubscribe:child", "unsubscribe:parent"]);
  });

  test("a request buffered on stdin is held even when the child's hello also arrives inline", async () => {
    const never = new Promise<void>(() => {});
    const request = '{"jsonrpc":"2.0","id":1}\n';
    const io: HandshakePhaseIo = {
      writeChild() {},
      onChildData(cb) {
        cb(enc.encode(`${HELLO}\n`));
        return () => {};
      },
      onParentData(cb) {
        cb(enc.encode(request));
        return () => {};
      },
      childEnded: never,
      parentEnded: never,
      stopRequested: never,
    };
    const r = await runHandshakePhase(io, OPTS);
    expect(r.outcome).toEqual({ ok: true, version: "1" });
    expect(dec.decode(r.heldParentIn)).toBe(request);
  });

  test("a parent overflow while subscribing refuses before the child is subscribed", async () => {
    const never = new Promise<void>(() => {});
    const log: string[] = [];
    const io: HandshakePhaseIo = {
      writeChild() {},
      onChildData() {
        log.push("subscribe:child");
        return () => {};
      },
      onParentData(cb) {
        cb(new Uint8Array(HELD_STDIN_MAX_BYTES + 1));
        return () => log.push("unsubscribe:parent");
      },
      childEnded: never,
      parentEnded: never,
      stopRequested: never,
    };
    const r = await runHandshakePhase(io, OPTS);
    expect(refusal(r)).toBe("no-common-version");
    expect(log).toEqual(["unsubscribe:parent"]);
  });
});
