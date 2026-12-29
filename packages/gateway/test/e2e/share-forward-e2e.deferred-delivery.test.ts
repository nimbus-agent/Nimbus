import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { buildFederationLanServer } from "../../src/federation/federation-server.ts";
import { PeerPairing } from "../../src/federation/peer-pairing.ts";
import { LocalIndex } from "../../src/index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../src/index/migrations/runner.ts";
import { SHARE_INBOX_V43_SQL } from "../../src/index/share-inbox-v43-sql.ts";
import { SHARE_RECORDS_V41_SQL } from "../../src/index/share-records-v41-sql.ts";
import { sendFederatedOverWire } from "../../src/ipc/lan-client.ts";
import { generateBoxKeypair } from "../../src/ipc/lan-crypto.ts";
import { buildShareFile, type ShareFile, verifyShareBytes } from "../../src/share/share-format.ts";
import { receiveForwardedShare } from "../../src/share/share-forward.ts";
import {
  drainPending,
  insertPendingForward,
  insertReceivedShare,
  listReceivedShares,
  markDelivered,
} from "../../src/share/share-inbox-store.ts";
import { edKp, makeShareBody, makeShareInboxDb, until } from "./share-forward-e2e.test-helpers.ts";

/**
 * Create a minimal in-memory DB with just share_records + share_inbox for a sender gateway.
 * Mirrors how the production assemble.ts wires the forward deps.
 */
function makeShareDb(): Database {
  const db = new Database(":memory:");
  db.exec(SHARE_RECORDS_V41_SQL);
  db.exec(SHARE_INBOX_V43_SQL);
  return db;
}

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

test("P4 — deferred path: forward to not-yet-paired pubkey queues; drainOnPair delivers once paired", async () => {
  // -----------------------------------------------------------------------
  // This test proves the drain-on-pair property end-to-end using real in-process components.
  // We use real share_inbox DB operations (insertPendingForward / drainPending / markDelivered)
  // and the real receiveForwardedShare path, then simulate the pairing-triggered drain.
  // -----------------------------------------------------------------------

  // Build a valid signed share (origin key = senderEdKp).
  const senderEdKp = edKp(0x42);
  const body = makeShareBody("sender-gw", senderEdKp);
  const share: ShareFile = buildShareFile(body, senderEdKp.privkeyB64, senderEdKp.pubkeyB64);

  // Sender's share_inbox DB (tracks pending outbound forwards).
  const senderDb = makeShareDb();

  // Recipient's Ed25519 share-signing pubkey (the "box" pubkey used as address here).
  const recipientEdKp = edKp(0xcc);
  const recipientPubkey = recipientEdKp.pubkeyB64;

  // -----------------------------------------------------------------------
  // STEP 1: Sender queues a forward to recipientPubkey (not yet paired).
  // Simulates forwardShare's queuePending path.
  // -----------------------------------------------------------------------
  insertPendingForward(senderDb, { recipientPubkey, share, now: Date.now() });

  // Assert: one pending row exists for this recipient, inbox is empty.
  const pending = drainPending(senderDb, recipientPubkey);
  expect(pending).toHaveLength(1);
  expect(pending[0]!.contentHash).toBe(share.contentHash);
  expect(pending[0]!.direction).toBe("pending");
  expect(pending[0]!.status).toBe("pending");

  // Recipient's inbox is empty at this point.
  const recipientDb = makeShareInboxDb();
  expect(listReceivedShares(recipientDb, {})).toHaveLength(0);

  // -----------------------------------------------------------------------
  // STEP 2: Pair event fires — drain the pending forward by delivering to the recipient.
  // Simulates the real drainOnPair hook in assemble.ts, using the real receiveForwardedShare.
  // -----------------------------------------------------------------------
  for (const row of pending) {
    const outcome = await receiveForwardedShare(row.share, {
      now: () => Date.now(),
      storeReceived: (s) => insertReceivedShare(recipientDb, { share: s, now: Date.now() }),
    });
    expect(outcome.ok).toBe(true);
    markDelivered(senderDb, row.id);
  }

  // -----------------------------------------------------------------------
  // P4a: Sender's pending row is now 'delivered' (not re-drained).
  // -----------------------------------------------------------------------
  const afterDrain = drainPending(senderDb, recipientPubkey);
  expect(afterDrain).toHaveLength(0);

  // -----------------------------------------------------------------------
  // P4b: Recipient's inbox has the share as an INERT received row.
  // -----------------------------------------------------------------------
  const received = listReceivedShares(recipientDb, {});
  expect(received).toHaveLength(1);
  const row = received[0]!;
  expect(row.direction).toBe("received");
  expect(row.originLabel).toBe("sender-gw");
  expect(row.hops).toBe(0); // origin emit, no forwarder hop

  // P3: Verify the drained share's sig is intact.
  const bytes = new TextEncoder().encode(JSON.stringify(row.share));
  const verify = verifyShareBytes(bytes, { now: Date.now() });
  expect(verify.signatureValid).toBe(true);
  expect(verify.contentHashValid).toBe(true);

  // P1: Receiving is inert — no execution pathway exists; receiveForwardedShare only stores.
  // (The ReceiveShareDeps.storeReceived is the ONLY side-effect, proven above. The share-inbox
  // DB has no connection to the engine/executor/embedding — this is structural by the absence
  // of those deps in the receiveShareDeps interface.)
}, 30_000);

test("P4 (seam) — onPairComplete seam drives the drain end-to-end via real PeerPairing.approveInboundPair", async () => {
  // -----------------------------------------------------------------------
  // Proves: real PeerPairing.onPairComplete → real drain closure → real NaCl wire
  //         → real receiveForwardedShare → B's inbox row.
  // The drain is NOT called inline — it is fired only through approveInboundPair.
  // -----------------------------------------------------------------------

  // -----------------------------------------------------------------------
  // SETUP: Gateway B (recipient) — real LanServer with receiveShareDeps.
  // -----------------------------------------------------------------------
  const bDb = makeShareInboxDb();
  const bIndexDb = new Database(":memory:");
  runIndexedSchemaMigrations(bIndexDb, 95);
  const bIndex = new LocalIndex(bIndexDb);
  const bBoxKp = generateBoxKeypair();

  const bReceiveDeps = {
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
    receiveShareDeps: bReceiveDeps,
  });
  await bBuilt.lanServer.start();
  toStop.push(bBuilt.lanServer);
  const bPort = bBuilt.lanServer.listenAddr()?.port as number;
  expect(typeof bPort).toBe("number");

  // -----------------------------------------------------------------------
  // SETUP: Gateway A (sender) — real index DB + real share_records DB.
  // -----------------------------------------------------------------------
  const aIndexDb = new Database(":memory:");
  runIndexedSchemaMigrations(aIndexDb, 95);
  const aIndex = new LocalIndex(aIndexDb);
  const aBoxKp = generateBoxKeypair();
  const aDb = makeShareDb();

  // -----------------------------------------------------------------------
  // Register A as a known peer on B's side so B's NaCl session accepts A.
  // (Mirrors what existing P2+P3 hop-chain test does for bBoxKp on C.)
  // -----------------------------------------------------------------------
  bIndex.addLanPeer({
    peerId: "peer:a-drain",
    peerPubkey: aBoxKp.publicKey,
    direction: "inbound",
  });

  // -----------------------------------------------------------------------
  // STEP 1: Queue a pending forward to B's box pubkey BEFORE pairing.
  // B is not yet a peer in A's index — this is the deferred case.
  // -----------------------------------------------------------------------
  const senderEdKp = edKp(0x77);
  const body = makeShareBody("drain-seam-gw", senderEdKp);
  const share: ShareFile = buildShareFile(body, senderEdKp.privkeyB64, senderEdKp.pubkeyB64);

  // Key pending forwards by B's box pubkey (base64) — mirrors assemble.ts.
  const bPubkeyB64 = Buffer.from(bBoxKp.publicKey).toString("base64");
  insertPendingForward(aDb, { recipientPubkey: bPubkeyB64, share, now: Date.now() });

  // Confirm the row is pending before any pairing.
  expect(drainPending(aDb, bPubkeyB64)).toHaveLength(1);
  expect(listReceivedShares(bDb, {})).toHaveLength(0);

  // -----------------------------------------------------------------------
  // STEP 2: Build the REAL drainOnPair closure (mirrors assemble.ts wiring).
  // It resolves peerId → peer row in A's index → host/port → wire delivery.
  // -----------------------------------------------------------------------
  const drainOnPair = async (peerId: string): Promise<void> => {
    // Resolve the peer row (registered by approveInboundPair before we are called).
    const peer = aIndex.listLanPeers().find((p) => p.peer_id === peerId);
    if (peer === undefined || peer.host_ip === null || peer.host_port === null) return;

    const recipientPubkeyB64 = Buffer.from(peer.peer_pubkey).toString("base64");
    const rows = drainPending(aDb, recipientPubkeyB64);
    for (const row of rows) {
      await sendFederatedOverWire({
        host: peer.host_ip,
        port: peer.host_port,
        selfKp: aBoxKp,
        peerPubkey: peer.peer_pubkey,
        method: "federation.shareReceive",
        params: { share: row.share },
        answerTimeoutMs: 5000,
        link: { known: 1 },
      });
      markDelivered(aDb, row.id);
    }
  };

  // -----------------------------------------------------------------------
  // STEP 3: Construct real PeerPairing with the drain seam, then fire it via
  // approveInboundPair — this is the ONLY path that triggers the drain.
  // -----------------------------------------------------------------------
  const aPairing = new PeerPairing(aIndex, undefined, drainOnPair);

  // Approve B as an inbound peer, supplying B's host/port so the peer row is
  // reachable (approveInboundPair persists the row then fires onPairComplete).
  aPairing.approveInboundPair({
    peerPubkey: bBoxKp.publicKey,
    hostIp: "127.0.0.1",
    hostPort: bPort,
  });

  // -----------------------------------------------------------------------
  // P4a: Poll B's inbox until the drained share arrives (onPairComplete is async/best-effort).
  // -----------------------------------------------------------------------
  const row = await until(
    () => {
      const rows = listReceivedShares(bDb, {});
      return rows.length > 0 ? rows[0] : undefined;
    },
    "drained share in B inbox via onPairComplete seam",
    10_000,
  );
  expect(row).toBeDefined();
  expect(row!.direction).toBe("received");
  expect(row!.originLabel).toBe("drain-seam-gw");

  // P4b: markDelivered worked — drainPending returns empty. Polled, not asserted at once: B stores
  // the share BEFORE it answers, and A marks it delivered only after that answer arrives, so B's
  // inbox row is observable while A's `markDelivered` is still pending. Under load (the macOS leg
  // with `bun test --parallel`) that window was wide enough to fail an immediate check.
  await until(
    () => (drainPending(aDb, bPubkeyB64).length === 0 ? true : undefined),
    "A's pending forward marked delivered after B received it",
    10_000,
  );
  expect(drainPending(aDb, bPubkeyB64)).toHaveLength(0);

  // Cleanup
  bIndex.close();
  bIndexDb.close();
  aIndex.close();
  aIndexDb.close();
}, 60_000);
