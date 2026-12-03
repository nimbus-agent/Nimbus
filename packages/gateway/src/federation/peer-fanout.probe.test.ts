import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { KnownNamespaceStore } from "../index/known-namespace-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import type { BoxKeypair } from "../ipc/lan-crypto.ts";
import { fanOutProbe } from "./peer-fanout.ts";

const SELF: BoxKeypair = { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) };

function freshDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 38);
  return db;
}

function onePeer(db: Database): LocalIndex {
  const idx = new LocalIndex(db);
  idx.addLanPeer({
    peerId: "peer:aa",
    peerPubkey: new Uint8Array(32).fill(1),
    direction: "outbound",
    hostIp: "127.0.0.1",
    hostPort: 7401,
    displayName: "Alice",
  });
  return idx;
}

describe("fanOutProbe", () => {
  it("maps a peer's answer into a PeerProbeResult", async () => {
    const db = freshDb();
    const index = onePeer(db);
    const store = new KnownNamespaceStore(db);
    const send = async () => ({ touched: true, lastSeenDaysAgo: 2 });
    const out = await fanOutProbe(
      { index, selfIdentity: SELF, sendOverWire: send, store },
      { resourceRef: "i-12345", purpose: "janitor" },
    );
    expect(out.perPeer).toEqual([
      { peerId: "peer:aa", displayName: "Alice", touched: true, lastSeenDaysAgo: 2 },
    ]);
    expect(out.gaps).toEqual([]);
  });

  it("an untouched answer maps lastSeenDaysAgo to null", async () => {
    const db = freshDb();
    const index = onePeer(db);
    const store = new KnownNamespaceStore(db);
    const send = async () => ({ touched: false });
    const out = await fanOutProbe(
      { index, selfIdentity: SELF, sendOverWire: send, store },
      { resourceRef: "i-12345", purpose: "janitor" },
    );
    expect(out.perPeer[0]).toEqual({
      peerId: "peer:aa",
      displayName: "Alice",
      touched: false,
      lastSeenDaysAgo: null,
    });
  });

  it("a transport error becomes a gap (never counted as idle)", async () => {
    const db = freshDb();
    const index = onePeer(db);
    const store = new KnownNamespaceStore(db);
    const send = async () => {
      throw new Error("timeout");
    };
    const out = await fanOutProbe(
      { index, selfIdentity: SELF, sendOverWire: send, store },
      { resourceRef: "i-12345", purpose: "janitor" },
    );
    expect(out.perPeer).toEqual([]);
    expect(out.gaps).toHaveLength(1);
    expect(out.gaps[0]?.detail).toContain("timeout");
  });
});

/** Ask the one peer `Alice` and return what fanOutProbe made of `answer`. */
async function probeWith(answer: () => unknown, index?: LocalIndex) {
  const db = freshDb();
  const idx = index ?? onePeer(db);
  return fanOutProbe(
    {
      index: idx,
      selfIdentity: SELF,
      sendOverWire: async () => answer(),
      store: new KnownNamespaceStore(db),
    },
    { resourceRef: "i-12345", purpose: "janitor" },
  );
}

describe("fanOutProbe — an answer it cannot use is a gap, never clear", () => {
  it("an error envelope is a gap naming the peer and the error", async () => {
    const out = await probeWith(() => ({ kind: "error", error: "rate_limited" }));
    expect(out.perPeer).toEqual([]);
    expect(out.gaps).toEqual([
      { category: "missing_connector", detail: "peer Alice: rate_limited" },
    ]);
  });

  it("an error envelope that also says touched:false is still a gap", async () => {
    const out = await probeWith(() => ({ kind: "error", error: "no_grant", touched: false }));
    expect(out.perPeer).toEqual([]);
    expect(out.gaps[0]?.detail).toBe("peer Alice: no_grant");
  });

  it.each([
    ["no error field", { kind: "error" }],
    ["an empty error", { kind: "error", error: "" }],
    ["a blank error", { kind: "error", error: "  \n " }],
    ["a non-string error", { kind: "error", error: 42 }],
  ])("an envelope with %s says 'error'", async (_label, answer) => {
    const out = await probeWith(() => answer);
    expect(out.gaps[0]?.detail).toBe("peer Alice: error");
  });

  it("a peer's error text can never start a line or run on in ## Gaps", async () => {
    const injected = await probeWith(() => ({ kind: "error", error: "denied\n\n## Idle" }));
    expect(injected.gaps[0]?.detail).toBe("peer Alice: denied ## Idle");
    const long = await probeWith(() => ({ kind: "error", error: "x".repeat(500) }));
    expect(long.gaps[0]?.detail).toBe(`peer Alice: ${"x".repeat(80)}…`);
  });

  it.each([
    ["{}", {}],
    ["[]", []],
    ['"yes"', "yes"],
    ["42", 42],
    ["null", null],
    ["undefined", undefined],
    ['touched:"true"', { touched: "true" }],
  ])("%s is an unrecognised answer", async (_label, answer) => {
    const out = await probeWith(() => answer);
    expect(out.perPeer).toEqual([]);
    expect(out.gaps).toEqual([
      { category: "missing_connector", detail: "peer Alice: unrecognised probe answer" },
    ]);
  });

  it.each([
    ["-1", -1],
    ["2.5", 2.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ['"2"', "2"],
    ["omitted", undefined],
  ])("a touch with recency %s keeps the touch, recency unknown", async (_label, days) => {
    const out = await probeWith(() =>
      days === undefined ? { touched: true } : { touched: true, lastSeenDaysAgo: days },
    );
    expect(out.perPeer[0]).toMatchObject({ touched: true, lastSeenDaysAgo: null });
    expect(out.gaps).toEqual([]);
  });

  it.each([0, -0])("a touch %s days ago is today, as +0", async (days) => {
    const out = await probeWith(() => ({ touched: true, lastSeenDaysAgo: days }));
    expect(Object.is(out.perPeer[0]?.lastSeenDaysAgo, 0)).toBe(true);
  });

  it("'not seen' never carries a recency", async () => {
    const out = await probeWith(() => ({ touched: false, lastSeenDaysAgo: 5 }));
    expect(out.perPeer[0]).toMatchObject({ touched: false, lastSeenDaysAgo: null });
  });

  it("a peer with no display name is named by its id", async () => {
    const db = freshDb();
    const idx = new LocalIndex(db);
    idx.addLanPeer({
      peerId: "peer:bb",
      peerPubkey: new Uint8Array(32).fill(2),
      direction: "outbound",
      hostIp: "127.0.0.1",
      hostPort: 7402,
    });
    const out = await probeWith(() => ({ kind: "error", error: "denied" }), idx);
    expect(out.gaps[0]?.detail).toBe("peer peer:bb: denied");
  });

  it("a thrown peer error is collapsed to one line and bounded", async () => {
    const injected = await probeWith(() => {
      throw new Error("lan-client: peer error -32603 boom\n\n## Idle");
    });
    expect(injected.gaps[0]?.detail).toBe("peer Alice: lan-client: peer error -32603 boom ## Idle");
    const long = await probeWith(() => {
      throw new Error("y".repeat(1000));
    });
    expect(long.gaps[0]?.detail).toBe(`peer Alice: ${"y".repeat(300)}…`);
  });

  it("a teammate that paired with us, with no address, is a gap — and is not asked", async () => {
    const db = freshDb();
    const idx = onePeer(db);
    idx.addLanPeer({
      peerId: "peer:cc",
      peerPubkey: new Uint8Array(32).fill(3),
      direction: "inbound",
      hostIp: "127.0.0.1",
      displayName: "Carol",
    });
    const asked: string[] = [];
    const out = await fanOutProbe(
      {
        index: idx,
        selfIdentity: SELF,
        store: new KnownNamespaceStore(db),
        sendOverWire: async (_ip, port) => {
          asked.push(String(port));
          return { touched: false };
        },
      },
      { resourceRef: "i-12345", purpose: "janitor" },
    );
    expect(asked).toEqual(["7401"]);
    expect(out.perPeer.map((p) => p.peerId)).toEqual(["peer:aa"]);
    expect(out.gaps).toEqual([
      {
        category: "missing_connector",
        detail:
          "peer Carol: no address to ask it at — it paired with this gateway; pair from this side too",
      },
    ]);
  });
});
