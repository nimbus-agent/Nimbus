import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { KnownNamespaceStore } from "../index/known-namespace-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import type { SendFederatedOverWireOptions } from "../ipc/lan-client.ts";
import type { BoxKeypair } from "../ipc/lan-crypto.ts";
import { type JanitorContext, runJanitor } from "./janitor.ts";

const SELF: BoxKeypair = { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) };

/** Polls `predicate()` until true or the deadline — deterministic replacement for fixed sleeps. */
async function waitForNotify(
  predicate: () => boolean,
  { timeoutMs = 1_000, stepMs = 5 }: { timeoutMs?: number; stepMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`waitForNotify: timed out after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

function baseCtx(db: Database, send: NonNullable<JanitorContext["sendOverWire"]>): JanitorContext {
  const index = new LocalIndex(db);
  index.addLanPeer({
    peerId: "peer:aa",
    peerPubkey: new Uint8Array(32).fill(1),
    direction: "outbound",
    hostIp: "127.0.0.1",
    hostPort: 7401,
    displayName: "Alice",
  });
  return {
    db,
    index,
    selfIdentity: SELF,
    store: new KnownNamespaceStore(db),
    sendOverWire: send,
    notify: () => {},
    sessionId: "s1",
  };
}

function freshDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 38);
  return db;
}

test("all peers clear (≥ idleDays) → idle proposal with named cleanup", async () => {
  const db = freshDb();
  const brief = await runJanitor(
    {
      resourceRef: "i-12345",
      idleDays: 7,
      cleanupAction: "cloud.instance.terminate",
      allowGaps: false,
    },
    baseCtx(db, async () => ({ touched: false })),
  );
  expect(brief.idle).toBe(true);
  expect(brief.proposalSuppressed).toBe(false);
  expect(brief.cleanupAction).toBe("cloud.instance.terminate");
  expect(brief.peersClear).toBe(1);
});

test("a peer touched within idleDays → not idle", async () => {
  const db = freshDb();
  const brief = await runJanitor(
    { resourceRef: "i-12345", idleDays: 7, cleanupAction: null, allowGaps: false },
    baseCtx(db, async () => ({ touched: true, lastSeenDaysAgo: 2 })),
  );
  expect(brief.idle).toBe(false);
  expect(brief.peersTouched).toHaveLength(1);
  expect(brief.peersTouched[0]?.who).toBe("Alice");
});

test("a touched peer OUTSIDE the idle window does not block the proposal", async () => {
  const db = freshDb();
  const brief = await runJanitor(
    { resourceRef: "i-12345", idleDays: 7, cleanupAction: null, allowGaps: false },
    baseCtx(db, async () => ({ touched: true, lastSeenDaysAgo: 30 })),
  );
  expect(brief.idle).toBe(true);
});

test("a gap suppresses the proposal unless allowGaps", async () => {
  const failing = async () => {
    throw new Error("offline");
  };
  const strict = await runJanitor(
    { resourceRef: "i-12345", idleDays: 7, cleanupAction: null, allowGaps: false },
    baseCtx(freshDb(), failing),
  );
  expect(strict.proposalSuppressed).toBe(true);
  expect(strict.idle).toBe(false);
  const lenient = await runJanitor(
    { resourceRef: "i-12345", idleDays: 7, cleanupAction: null, allowGaps: true },
    baseCtx(freshDb(), failing),
  );
  expect(lenient.proposalSuppressed).toBe(false);
});

test("a too-short ref is flagged as a gap, naming the length, and never proposes", async () => {
  const brief = await runJanitor(
    { resourceRef: "ab", idleDays: 7, cleanupAction: null, allowGaps: true },
    baseCtx(freshDb(), async () => ({ touched: false })),
  );
  expect(brief.idle).toBe(false);
  const gap = brief.gaps.find((g) => g.detail.includes("resourceRef"));
  expect(gap?.detail).toContain("at least 4");
  expect(gap?.detail).toContain("got 2");
});

test("a long ref with an unsupported character is flagged for its CHARACTER SET, not length", async () => {
  // 29 chars. The gap used to read "too short or malformed (min 4 chars)", which
  // sent anyone debugging it looking for a length problem that did not exist —
  // `#` simply is not in the allowed set.
  const brief = await runJanitor(
    {
      resourceRef: "repo:acme/payments#branch/wip",
      idleDays: 7,
      cleanupAction: null,
      allowGaps: true,
    },
    baseCtx(freshDb(), async () => ({ touched: false })),
  );
  expect(brief.idle).toBe(false);
  const gap = brief.gaps.find((g) => g.detail.includes("resourceRef"));
  expect(gap?.detail).toContain("only letters, digits");
  expect(gap?.detail).not.toContain("at least");
});

test("emitJanitorBrief fires janitor.briefReady", async () => {
  const db = freshDb();
  const seen: string[] = [];
  const ctx = {
    ...baseCtx(db, async () => ({ touched: false })),
    notify: (m: string) => seen.push(m),
  };
  const { emitJanitorBrief } = await import("./janitor.ts");
  await emitJanitorBrief(
    { resourceRef: "i-12345", idleDays: 7, cleanupAction: null, allowGaps: false },
    ctx,
  );
  await waitForNotify(() => seen.includes("janitor.briefReady"));
  expect(seen).toContain("janitor.briefReady");
});

/** A context with Alice (outbound) plus a second peer, Bob (outbound) or Carol (inbound, no port). */
function twoPeerCtx(
  db: Database,
  second: "bob" | "carol",
  send: NonNullable<JanitorContext["sendOverWire"]>,
): JanitorContext {
  const ctx = baseCtx(db, send);
  ctx.index.addLanPeer(
    second === "bob"
      ? {
          peerId: "peer:bb",
          peerPubkey: new Uint8Array(32).fill(2),
          direction: "outbound",
          hostIp: "127.0.0.1",
          hostPort: 7402,
          displayName: "Bob",
        }
      : {
          peerId: "peer:cc",
          peerPubkey: new Uint8Array(32).fill(3),
          direction: "inbound",
          hostIp: "127.0.0.1",
          displayName: "Carol",
        },
  );
  return ctx;
}

const STRICT = { resourceRef: "i-12345", idleDays: 7, cleanupAction: null, allowGaps: false };
const LENIENT = { ...STRICT, allowGaps: true };

test("a peer answering with an error envelope is never clear", async () => {
  const send = async () => ({ kind: "error", error: "rate_limited" });
  const strict = await runJanitor(STRICT, baseCtx(freshDb(), send));
  expect(strict.idle).toBe(false);
  expect(strict.proposalSuppressed).toBe(true);
  expect(strict.peersClear).toBe(0);
  expect(strict.gaps.map((g) => g.detail)).toContain("peer Alice: rate_limited");
  const lenient = await runJanitor(LENIENT, baseCtx(freshDb(), send));
  expect(lenient.idle).toBe(false);
});

test("one clear peer beside an unreadable one: withheld, and allowGaps keeps the clear answer", async () => {
  const send = async ({ port }: SendFederatedOverWireOptions) =>
    port === 7401 ? { touched: false } : {};
  const strict = await runJanitor(STRICT, twoPeerCtx(freshDb(), "bob", send));
  expect(strict.idle).toBe(false);
  expect(strict.proposalSuppressed).toBe(true);
  const lenient = await runJanitor(LENIENT, twoPeerCtx(freshDb(), "bob", send));
  expect(lenient.idle).toBe(true);
  expect(lenient.peersClear).toBe(1);
  expect(lenient.gaps).toHaveLength(1);
});

test("a teammate that paired with us, and so cannot be asked, withholds the proposal", async () => {
  const brief = await runJanitor(
    STRICT,
    twoPeerCtx(freshDb(), "carol", async () => ({ touched: false })),
  );
  expect(brief.idle).toBe(false);
  expect(brief.proposalSuppressed).toBe(true);
  expect(brief.gaps.some((g) => g.detail.includes("Carol: no address to ask it at"))).toBe(true);
});

test("a touch with no recency counts as still in use", async () => {
  const brief = await runJanitor(
    STRICT,
    baseCtx(freshDb(), async () => ({ touched: true })),
  );
  expect(brief.idle).toBe(false);
  expect(brief.peersTouched).toEqual([{ peerId: "peer:aa", who: "Alice", lastSeenDaysAgo: null }]);
});
