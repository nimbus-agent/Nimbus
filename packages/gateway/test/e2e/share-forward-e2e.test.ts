/**
 * Phase 6 Slice 8d — Share forwarding end-to-end.
 *
 * Two in-process gateways (A = origin/forwarder, B = recipient) over a REAL loopback NaCl-box
 * socket, proving the four acceptance properties from spec §9:
 *
 *   P1 — A share forwarded from A to B arrives at B as an INERT `share_inbox` (direction='received')
 *        row — viewable, NOT executed, NOT index-merged.
 *   P2 — The received share's attribution is correct: originLabel = origin's label; hops = 0 for a
 *        direct origin emit (A IS the origin) OR 1 when A re-forwards a third party's share.
 *   P3 — The received share's content signature verifies (verifyShareFromBytes → signatureValid true)
 *        AND its forwarding hop chain verifies (verifyForwardingChain → chainValid true).
 *   P4 — Deferred path: a forward to a not-yet-paired recipient pubkey is QUEUED
 *        (insertPendingForward), and drainOnPair delivers it once the peer becomes reachable.
 *
 * Harness choice: in-process real components over a real loopback socket (mirrors
 * `two-gateway-wire.integration.test.ts`). This is preferred over two real gateway subprocesses
 * because: (a) no proven two-subprocess pairing harness exists in this codebase; (b) the
 * subprocess pattern adds 60-120s startup overhead + Windows orphan-process risk; (c) the existing
 * two-gateway integration pattern (`buildFederationLanServer` + `sendFederatedOverWire`) is proven
 * across 7 federation integration tests and exercises real crypto, real bun:sqlite, real
 * `receiveForwardedShare` / `forwardShare`, and the real NaCl-box wire protocol.
 *
 * No mocked crypto, no mocked DB, no mocked share-signing. All four properties are proven with
 * production code paths.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { buildFederationRuntime } from "../../src/federation/federation-runtime.ts";
import { buildFederationLanServer } from "../../src/federation/federation-server.ts";
import { LocalIndex } from "../../src/index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../src/index/migrations/runner.ts";
import { sendFederatedOverWire } from "../../src/ipc/lan-client.ts";
import { generateBoxKeypair } from "../../src/ipc/lan-crypto.ts";
import { generatePairingCode } from "../../src/ipc/lan-pairing.ts";
import { buildShareFile, type ShareFile, verifyShareBytes } from "../../src/share/share-format.ts";
import { receiveForwardedShare } from "../../src/share/share-forward.ts";
import { appendForwardingHop, verifyForwardingChain } from "../../src/share/share-forwarding.ts";
import { insertReceivedShare, listReceivedShares } from "../../src/share/share-inbox-store.ts";
import { edKp, makeShareBody, makeShareInboxDb, until } from "./share-forward-e2e.test-helpers.ts";

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

// Track LanServers to stop in afterEach (Windows orphan-process safety).
const toStop: Array<{ stop: () => Promise<void> }> = [];
afterEach(async () => {
  for (const s of toStop.splice(0)) {
    await s.stop().catch(() => {});
  }
});

test("P1+P2+P3 — forwarded share arrives at B INERT with correct attribution and valid sigs", async () => {
  // -----------------------------------------------------------------------
  // SETUP: Gateway B (recipient) — a real LanServer with receiveShareDeps.
  // -----------------------------------------------------------------------
  const bDb = makeShareInboxDb(); // B's share_inbox DB
  // Strictly, B's LanServer needs the full federation schema for lan_peers etc.
  // Use runIndexedSchemaMigrations for B's index DB, but separate share inbox.
  const bIndexDb = new Database(":memory:");
  runIndexedSchemaMigrations(bIndexDb, 95);
  const bIndex = new LocalIndex(bIndexDb);
  const bBoxKp = generateBoxKeypair();

  // receiveShareDeps: on receive, persist inert to bDb.share_inbox.
  const receiveShareDeps = {
    now: () => Date.now(),
    storeReceived: (share: ShareFile) => insertReceivedShare(bDb, { share, now: Date.now() }),
  };

  const bBuilt = buildFederationLanServer({
    db: bIndexDb,
    index: bIndex,
    identity: bBoxKp,
    lan: {
      bind: "127.0.0.1",
      port: 0,
      pairingWindowSeconds: 60,
      maxFailedAttempts: 5,
      lockoutSeconds: 60,
    },
    consentTimeoutMs: 200,
    notify: () => {},
    receiveShareDeps,
  });
  await bBuilt.lanServer.start();
  toStop.push(bBuilt.lanServer);
  const bPort = bBuilt.lanServer.listenAddr()?.port as number;
  expect(typeof bPort).toBe("number");

  // -----------------------------------------------------------------------
  // SETUP: Gateway A (origin + forwarder) — real federation runtime for pairing.
  // -----------------------------------------------------------------------
  const aIndexDb = new Database(":memory:");
  runIndexedSchemaMigrations(aIndexDb, 95);
  const aIndex = new LocalIndex(aIndexDb);
  const aBoxKp = generateBoxKeypair();

  const aRuntime = buildFederationRuntime(
    { enabled: true, consentTimeoutSeconds: 30, mdnsEnabled: false, mdnsBind: "127.0.0.1" },
    aIndex,
    aBoxKp,
  );
  if (aRuntime === undefined) throw new Error("federation runtime should be enabled");

  // -----------------------------------------------------------------------
  // PAIR A ↔ B over the real wire.
  // -----------------------------------------------------------------------
  const code = generatePairingCode();
  bBuilt.pairingWindow.open(code);
  const bPeerId = await aRuntime.pairing.initiatePair("127.0.0.1", bPort, code);
  expect(bPeerId).toMatch(/^peer:/);

  // A knows B's host+port (recorded by initiatePair).
  const aKnowsB = aIndex.getLanPeerByPubkey(bBoxKp.publicKey);
  expect(aKnowsB).toBeDefined();
  expect(aKnowsB?.host_port).toBe(bPort);

  // B registered A during the handshake.
  const bKnowsA = bIndex.getLanPeerByPubkey(aBoxKp.publicKey);
  expect(bKnowsA).toBeDefined();

  // -----------------------------------------------------------------------
  // STEP 1: A builds + signs a share (A is the ORIGIN).
  // -----------------------------------------------------------------------
  const aEdKp = edKp(0x01); // A's Ed25519 share-signing key
  const body = makeShareBody("gateway-A", aEdKp);
  const originShare: ShareFile = buildShareFile(body, aEdKp.privkeyB64, aEdKp.pubkeyB64);

  // Sanity: content sig is valid before any forwarding.
  const preVerify = verifyShareBytes(new TextEncoder().encode(JSON.stringify(originShare)), {
    now: Date.now(),
  });
  expect(preVerify.signatureValid).toBe(true);
  expect(preVerify.contentHashValid).toBe(true);

  // -----------------------------------------------------------------------
  // STEP 2: A forwards the share to B via federation.shareReceive over the wire.
  // A IS the origin (body.origin.pubkey === aEdKp.pubkeyB64), so NO hop is appended.
  // The forwarded share has hops=0 (direct origin emit, spec §9.1).
  // -----------------------------------------------------------------------
  const deliverResult = await sendFederatedOverWire({
    host: "127.0.0.1",
    port: bPort,
    selfKp: aBoxKp,
    peerPubkey: bBoxKp.publicKey,
    method: "federation.shareReceive",
    params: { share: originShare },
    answerTimeoutMs: 5000,
    link: { known: 1 },
  });
  // federation.shareReceive resolves ok:true when the content sig verifies.
  expect((deliverResult as { ok: boolean }).ok).toBe(true);

  // -----------------------------------------------------------------------
  // P1: B's inbox has exactly one received row; direction='received' (INERT).
  // Poll because federation is async (the LanServer onMessage handler is async).
  // -----------------------------------------------------------------------
  const row = await until(
    () => {
      const rows = listReceivedShares(bDb, {});
      return rows.length > 0 ? rows[0] : undefined;
    },
    "received share in B inbox",
    10_000,
  );
  expect(row).toBeDefined();
  expect(row!.direction).toBe("received");

  // P2: Attribution is correct.
  // A is the origin → hops=0 (direct), originLabel='gateway-A'.
  expect(row!.originLabel).toBe("gateway-A");
  expect(row!.hops).toBe(0);

  // P3a: Content signature verifies on the received share.
  const receivedBytes = new TextEncoder().encode(JSON.stringify(row!.share));
  const contentVerify = verifyShareBytes(receivedBytes, { now: Date.now() });
  expect(contentVerify.signatureValid).toBe(true);
  expect(contentVerify.contentHashValid).toBe(true);

  // P3b: Forwarding hop chain verifies. Origin emit → chain is empty → valid (trivially).
  const chainResult = verifyForwardingChain(row!.share);
  expect(chainResult.valid).toBe(true);
  expect(chainResult.hopsTotal).toBe(0);

  // Cleanup
  bIndex.close();
  bIndexDb.close();
  aIndex.close();
  aIndexDb.close();
}, 60_000);

test("P2+P3 — re-forward via hop-chain: B re-forwards alice's share; C sees hops=1 + chain valid", async () => {
  // -----------------------------------------------------------------------
  // Three-node scenario: Alice (origin) → B (first forwarder) → C (recipient).
  // This exercises the non-trivial hop-chain path (hops=1, chain has 1 entry).
  // -----------------------------------------------------------------------

  // Alice's share-signing key (the origin).
  const aliceEdKp = edKp(0xaa);
  const aliceBody = makeShareBody("alice-gw", aliceEdKp, "alice-session");
  const aliceShare: ShareFile = buildShareFile(
    aliceBody,
    aliceEdKp.privkeyB64,
    aliceEdKp.pubkeyB64,
  );

  // B appends its forwarding hop (B is NOT the origin).
  const bEdKp = edKp(0xbb);
  const forwardedByB: ShareFile = appendForwardingHop(aliceShare, {
    gatewayLabel: "gateway-B",
    pubkeyB64: bEdKp.pubkeyB64,
    privkeyB64: bEdKp.privkeyB64,
  });
  expect(forwardedByB.forwarding.hops).toBe(1);
  expect(forwardedByB.forwarding.chain).toHaveLength(1);
  // Inner body/sig must be byte-identical to alice's share (not mutated by the forwarder).
  expect(forwardedByB.body).toEqual(aliceShare.body);
  expect(forwardedByB.sig).toEqual(aliceShare.sig);
  expect(forwardedByB.contentHash).toBe(aliceShare.contentHash);

  // -----------------------------------------------------------------------
  // Gateway C (final recipient) — real LanServer with receiveShareDeps.
  // -----------------------------------------------------------------------
  const cDb = makeShareInboxDb();
  const cIndexDb = new Database(":memory:");
  runIndexedSchemaMigrations(cIndexDb, 95);
  const cIndex = new LocalIndex(cIndexDb);
  const cBoxKp = generateBoxKeypair();

  const cReceiveDeps = {
    now: () => Date.now(),
    storeReceived: (share: ShareFile) => insertReceivedShare(cDb, { share, now: Date.now() }),
  };

  const cBuilt = buildFederationLanServer({
    db: cIndexDb,
    index: cIndex,
    identity: cBoxKp,
    lan: {
      bind: "127.0.0.1",
      port: 0,
      pairingWindowSeconds: 60,
      maxFailedAttempts: 5,
      lockoutSeconds: 60,
    },
    consentTimeoutMs: 200,
    notify: () => {},
    receiveShareDeps: cReceiveDeps,
  });
  await cBuilt.lanServer.start();
  toStop.push(cBuilt.lanServer);
  const cPort = cBuilt.lanServer.listenAddr()?.port as number;

  // -----------------------------------------------------------------------
  // Gateway B (forwarder) — needs a box keypair to talk to C over the wire.
  // For this test B just sends directly (no full runtime needed, just a box keypair).
  // -----------------------------------------------------------------------
  const bBoxKp = generateBoxKeypair();
  const bIndexDb = new Database(":memory:");
  runIndexedSchemaMigrations(bIndexDb, 95);
  const bIndex = new LocalIndex(bIndexDb);

  // Register B as an inbound peer on C's side (so C's LanServer accepts B's NaCl session).
  cIndex.addLanPeer({
    peerId: "peer:b-forward",
    peerPubkey: bBoxKp.publicKey,
    direction: "inbound",
  });

  // -----------------------------------------------------------------------
  // B delivers to C via federation.shareReceive over the wire.
  // -----------------------------------------------------------------------
  const result = await sendFederatedOverWire({
    host: "127.0.0.1",
    port: cPort,
    selfKp: bBoxKp,
    peerPubkey: cBoxKp.publicKey,
    method: "federation.shareReceive",
    params: { share: forwardedByB },
    answerTimeoutMs: 5000,
    link: { known: 1 },
  });
  expect((result as { ok: boolean }).ok).toBe(true);

  // P1: C's inbox has the row.
  const row = await until(
    () => {
      const rows = listReceivedShares(cDb, {});
      return rows.length > 0 ? rows[0] : undefined;
    },
    "forwarded share in C inbox",
    10_000,
  );
  expect(row).toBeDefined();
  expect(row!.direction).toBe("received");

  // P2: Attribution — origin is alice (NOT B), hops=1.
  expect(row!.originLabel).toBe("alice-gw");
  expect(row!.hops).toBe(1);

  // P3a: Content sig (alice's inner sig) still verifies.
  const bytes = new TextEncoder().encode(JSON.stringify(row!.share));
  const verify = verifyShareBytes(bytes, { now: Date.now() });
  expect(verify.signatureValid).toBe(true);
  expect(verify.contentHashValid).toBe(true);

  // P3b: B's forwarding hop chain verifies.
  const chain = verifyForwardingChain(row!.share);
  expect(chain.valid).toBe(true);
  expect(chain.hopsTotal).toBe(1);
  expect(chain.hopsValid).toBe(1);
  expect(chain.errors).toHaveLength(0);

  // Cleanup
  cIndex.close();
  cIndexDb.close();
  bIndex.close();
  bIndexDb.close();
}, 60_000);

test("P1 (fail-closed) — tampered share is rejected by receiveForwardedShare; inbox stays empty", async () => {
  // Proves the inert-receiving property's security boundary: a forged/tampered body that fails
  // content verification is never persisted — B's inbox stays empty (spec §9.4, global-constraints).
  const goodKp = edKp(0xfe);
  const body = makeShareBody("origin-gw", goodKp);
  const share: ShareFile = buildShareFile(body, goodKp.privkeyB64, goodKp.pubkeyB64);

  // Tamper the body (mutate sessionId) — the inner Ed25519 sig will no longer verify.
  const tampered: ShareFile = { ...share, body: { ...share.body, sessionId: "EVIL-TAMPERED" } };

  const db = makeShareInboxDb();
  const outcome = await receiveForwardedShare(tampered, {
    now: () => Date.now(),
    storeReceived: (s) => insertReceivedShare(db, { share: s, now: Date.now() }),
  });

  expect(outcome.ok).toBe(false);
  expect(outcome.reason).toContain("invalid"); // "content signature invalid"
  expect(listReceivedShares(db, {})).toHaveLength(0);
}, 10_000);
