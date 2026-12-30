import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { bytesToHex } from "@noble/hashes/utils.js";
import { type LanPeerRow, LocalIndex } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { dispatchFederationRpc, type FederationRpcContext } from "../ipc/federation-rpc.ts";
import { outboundPairHandshake, sendFederatedOverWire } from "../ipc/lan-client.ts";
import { generateBoxKeypair } from "../ipc/lan-crypto.ts";
import { generatePairingCode } from "../ipc/lan-pairing.ts";
import { OWNER } from "../ipc/testing/federation-rpc.test-helpers.ts";
import { connectRaw } from "../ipc/testing/lan-v2.test-helpers.ts";
import { type DeletionRecord, verifyDeletionRecord } from "../policy/deletion-record.ts";
import { encodeBase64 } from "../util/base64.ts";
import { generateEd25519Keypair } from "../util/ed25519.ts";
import { federationConsent } from "./consent-broker.ts";
import { InMemoryDiscoveryProvider } from "./discovery.ts";
import { buildFederationLanServer } from "./federation-server.ts";
import { lanLinkFor } from "./lan-link.ts";
import { PeerPairing } from "./peer-pairing.ts";

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
  federationConsent.setBroadcast(() => {});
});

test("buildFederationLanServer registers an inbound peer on a valid pair handshake", async () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION); // current: the v2 ratchet needs lan_peers.proto_version
  const index = new LocalIndex(db);
  db.run(`INSERT INTO item (id,service,type,external_id,title,body_preview,modified_at,synced_at,metadata)
          VALUES ('github:pr1','github','pull_request','pr1','Fix','b',10,1,'{}')`);

  const identity = generateBoxKeypair();
  const built = buildFederationLanServer({
    db,
    index,
    identity,
    lan: {
      bind: "127.0.0.1",
      port: 0,
      pairingWindowSeconds: 60,
      maxFailedAttempts: 3,
      lockoutSeconds: 60,
    },
    consentTimeoutMs: 1000,
    notify: () => {},
  });
  await built.lanServer.start();
  stop = () => built.lanServer.stop();
  const port = built.lanServer.listenAddr()?.port as number;

  const code = generatePairingCode();
  built.pairingWindow.open(code);
  const askerKp = generateBoxKeypair();
  // outboundPairHandshake takes 4 args: (host, port, code, selfKp)
  const hostPub = await outboundPairHandshake("127.0.0.1", port, code, askerKp);
  expect(Buffer.from(hostPub).toString("hex")).toBe(
    Buffer.from(identity.publicKey).toString("hex"),
  );

  // an inbound, read-only peer row now exists
  const row = index.getLanPeerByPubkey(askerKp.publicKey);
  expect(row).toBeDefined();
  expect(row?.direction).toBe("inbound");
  expect(row?.write_allowed).toBe(0);
  index.close();
});

test("onMessage forces the authenticated peerId (body peerId cannot impersonate)", async () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION); // current: the v2 ratchet needs lan_peers.proto_version
  const index = new LocalIndex(db);
  db.run(`INSERT INTO item (id,service,type,external_id,title,body_preview,modified_at,synced_at,metadata)
          VALUES ('github:pr1','github','pull_request','pr1','Fix','b',10,1,'{}')`);

  const identity = generateBoxKeypair();
  const built = buildFederationLanServer({
    db,
    index,
    identity,
    lan: {
      bind: "127.0.0.1",
      port: 0,
      pairingWindowSeconds: 60,
      maxFailedAttempts: 3,
      lockoutSeconds: 60,
    },
    consentTimeoutMs: 5000,
    notify: () => {},
  });
  await built.lanServer.start();
  const testStop = () => built.lanServer.stop();
  const port = built.lanServer.listenAddr()?.port as number;

  // Pair the asker so it becomes a known peer on the answerer
  const code = generatePairingCode();
  built.pairingWindow.open(code);
  const askerKp = generateBoxKeypair();
  await outboundPairHandshake("127.0.0.1", port, code, askerKp);

  // Compute the authenticated peerId for the asker
  const askerPeerId = `peer:${bytesToHex(askerKp.publicKey.subarray(0, 8))}`;

  // On the answerer's db: publish a namespace and grant the authenticated askerPeerId a standing grant
  const ctx: FederationRpcContext = {
    db,
    consentTimeoutMs: 5000,
    caller: OWNER,
    notify: () => {},
    discovery: new InMemoryDiscoveryProvider(),
    pairing: new PeerPairing(index),
  };
  await dispatchFederationRpc(
    "federation.namespace.publish",
    { name: "ns-imp", filters: [{ kind: "type", value: "pull_request" }] },
    ctx,
  );
  await dispatchFederationRpc(
    "federation.namespace.grant",
    { namespace: "ns-imp", peerId: askerPeerId, role: "viewer", standingConsent: true },
    ctx,
  );

  // Send query over the wire with a BOGUS body peerId — the answerer must use the
  // NaCl-authenticated askerPeerId (which holds the grant), not the body's "peer:bogus".
  const res = await sendFederatedOverWire({
    host: "127.0.0.1",
    port,
    selfKp: askerKp,
    peerPubkey: identity.publicKey,
    method: "federation.query",
    params: { namespace: "ns-imp", purpose: "test", peerId: "peer:bogus" },
    answerTimeoutMs: 5000,
    link: { known: 1 },
  });

  // If the answerer had honoured the body peerId, there would be no grant for "peer:bogus"
  // and it would return { kind: "error", error: "no_grant" }. An "ok" proves it used the
  // authenticated peerId.
  expect((res as { kind: string }).kind).toBe("ok");

  await testStop();
  index.close();
});

test("onMessage throws on an unhandled federation method (-32601 miss)", async () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION); // current: the v2 ratchet needs lan_peers.proto_version
  const index = new LocalIndex(db);

  const identity = generateBoxKeypair();
  const built = buildFederationLanServer({
    db,
    index,
    identity,
    lan: {
      bind: "127.0.0.1",
      port: 0,
      pairingWindowSeconds: 60,
      maxFailedAttempts: 3,
      lockoutSeconds: 60,
    },
    consentTimeoutMs: 1000,
    notify: () => {},
  });
  await built.lanServer.start();
  const testStop = () => built.lanServer.stop();
  const port = built.lanServer.listenAddr()?.port as number;

  // Pair the asker so the hello handshake succeeds
  const code = generatePairingCode();
  built.pairingWindow.open(code);
  const askerKp = generateBoxKeypair();
  await outboundPairHandshake("127.0.0.1", port, code, askerKp);

  // An unknown federation method reaches onMessage → dispatchFederationRpc miss → LanError(-32601)
  // → the encrypted error reply makes sendFederatedOverWire throw.
  let threw = false;
  try {
    await sendFederatedOverWire({
      host: "127.0.0.1",
      port,
      selfKp: askerKp,
      peerPubkey: identity.publicKey,
      method: "federation.bogusMethod",
      params: {},
      answerTimeoutMs: 5000,
      link: { known: 1 },
    });
  } catch {
    threw = true;
  }
  expect(threw).toBe(true);

  await testStop();
  index.close();
});

test("buildFederationLanServer threads purgeSign + deletePurgeContributions into the dispatch ctx", async () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION); // current: the v2 ratchet needs lan_peers.proto_version
  const index = new LocalIndex(db);

  // Auto-approve the local-operator consent prompt the answerer raises on federation.purge.
  federationConsent.setBroadcast((_m, params) => {
    const rid = (params as { requestId: string }).requestId;
    queueMicrotask(() => federationConsent.respond(rid, true));
  });

  const identity = generateBoxKeypair();
  const signerKp = generateEd25519Keypair();
  let deleteCalls = 0;
  const built = buildFederationLanServer({
    db,
    index,
    identity,
    lan: {
      bind: "127.0.0.1",
      port: 0,
      pairingWindowSeconds: 60,
      maxFailedAttempts: 3,
      lockoutSeconds: 60,
    },
    consentTimeoutMs: 1000,
    notify: () => {},
    // The two new Slice-4 ctx fields whose conditional spreads must both be taken (set side):
    purgeSign: { privkeyB64: encodeBase64(signerKp.privkey), selfPeerId: "peer:answerer" },
    deletePurgeContributions: (externalId, _peerId) => {
      expect(externalId).toBe("user-99");
      deleteCalls++;
      return 3;
    },
  });
  await built.lanServer.start();
  const testStop = () => built.lanServer.stop();
  const port = built.lanServer.listenAddr()?.port as number;

  // Pair the asker so the encrypted hello handshake authenticates it.
  const code = generatePairingCode();
  built.pairingWindow.open(code);
  const askerKp = generateBoxKeypair();
  await outboundPairHandshake("127.0.0.1", port, code, askerKp);

  // Send federation.purge over the wire — the answerer approves (auto-consent), deletes via the
  // threaded accessor, and returns a signed DeletionRecord attesting selfPeerId.
  const res = (await sendFederatedOverWire({
    host: "127.0.0.1",
    port,
    selfKp: askerKp,
    peerPubkey: identity.publicKey,
    method: "federation.purge",
    params: { externalId: "user-99" },
    answerTimeoutMs: 5000,
    link: { known: 1 },
  })) as { kind: string; record: DeletionRecord; sig: string };

  expect(res.kind).toBe("ok");
  expect(res.record.deletedCount).toBe(3);
  expect(res.record.peerId).toBe("peer:answerer");
  expect(verifyDeletionRecord(res.record, res.sig, encodeBase64(signerKp.pubkey))).toBe(true);
  expect(deleteCalls).toBe(1);

  await testStop();
  index.close();
});

// --- LAN forward secrecy (FS1): the ratchet, end to end (FS3: no old wire) -------------------

function startFederation() {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION);
  const index = new LocalIndex(db);
  const identity = generateBoxKeypair();
  const built = buildFederationLanServer({
    db,
    index,
    identity,
    lan: {
      bind: "127.0.0.1",
      port: 0,
      pairingWindowSeconds: 60,
      maxFailedAttempts: 5,
      lockoutSeconds: 60,
    },
    consentTimeoutMs: 1000,
    notify: () => {},
  });
  return { db, index, identity, built };
}

/** The asker's own index, holding one outbound row for the host it talks to. */
function askerSide(hostPubkey: Uint8Array, port: number) {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION);
  const index = new LocalIndex(db);
  index.addLanPeer({
    peerId: "peer:host",
    peerPubkey: hostPubkey,
    direction: "outbound",
    hostIp: "127.0.0.1",
    hostPort: port,
  });
  const row = () => index.getLanPeerByPubkey(hostPubkey) as LanPeerRow;
  return { index, row };
}

/** What an old-wire (v1) hello for `askerKp` gets from the host: whether it was closed, and the bytes back. */
async function oldWireHello(port: number, askerKp: { publicKey: Uint8Array }) {
  const conn = await connectRaw(port);
  const body = new TextEncoder().encode(
    JSON.stringify({
      kind: "hello",
      client_pubkey: Buffer.from(askerKp.publicKey).toString("base64"),
    }),
  );
  conn.writeFrame(body);
  return { closed: await conn.closed(), bytes: conn.received().length };
}

test("a v2 session ratchets both rows to 2; an old-wire hello for that peer gets nothing", async () => {
  const h = startFederation();
  await h.built.lanServer.start();
  stop = () => h.built.lanServer.stop();
  const port = h.built.lanServer.listenAddr()?.port as number;
  const askerKp = generateBoxKeypair();
  // A peer made before FS2 (a legacy pair, or a V19 row) starts at protocol 1 on the host.
  h.index.addLanPeer({ peerId: "peer:asker", peerPubkey: askerKp.publicKey, direction: "inbound" });
  expect(h.index.getLanPeerByPubkey(askerKp.publicKey)?.proto_version).toBe(1);

  const asker = askerSide(h.identity.publicKey, port);
  const res = (await sendFederatedOverWire({
    host: "127.0.0.1",
    port,
    selfKp: askerKp,
    peerPubkey: h.identity.publicKey,
    method: "federation.query",
    params: { namespace: "none", purpose: "test" },
    answerTimeoutMs: 5000,
    link: lanLinkFor(asker.row(), asker.index),
  })) as { kind: string };
  expect(res.kind).toBe("error");
  expect(h.index.getLanPeerByPubkey(askerKp.publicKey)?.proto_version).toBe(2); // responder
  expect(asker.row().proto_version).toBe(2); // initiator
  expect(lanLinkFor(asker.row(), asker.index).known).toBe(2);
  expect(await oldWireHello(port, askerKp)).toEqual({ closed: true, bytes: 0 });
});

test("every session notes the time on both sides, also between peers that already speak v2", async () => {
  const h = startFederation();
  await h.built.lanServer.start();
  stop = () => h.built.lanServer.stop();
  const port = h.built.lanServer.listenAddr()?.port as number;
  const askerKp = generateBoxKeypair();
  h.index.addLanPeer({
    peerId: "peer:asker",
    peerPubkey: askerKp.publicKey,
    direction: "inbound",
    protoVersion: 2,
  });
  const asker = askerSide(h.identity.publicKey, port);
  asker.index.markLanPeerProto(h.identity.publicKey, 2);
  const before = Date.now();
  await sendFederatedOverWire({
    host: "127.0.0.1",
    port,
    selfKp: askerKp,
    peerPubkey: h.identity.publicKey,
    method: "federation.query",
    params: { namespace: "none", purpose: "test" },
    answerTimeoutMs: 5000,
    link: lanLinkFor(asker.row(), asker.index),
  });
  const host = h.index.getLanPeerByPubkey(askerKp.publicKey);
  for (const seen of [host?.last_seen_at, asker.row().last_seen_at]) {
    expect(Date.parse(seen ?? "")).toBeGreaterThanOrEqual(before);
  }
});

test("FS3: a peer recorded at 1 that has never completed a v2 session gets no old-wire service", async () => {
  const h = startFederation();
  await h.built.lanServer.start();
  stop = () => h.built.lanServer.stop();
  const port = h.built.lanServer.listenAddr()?.port as number;
  const askerKp = generateBoxKeypair();
  h.index.addLanPeer({ peerId: "peer:asker", peerPubkey: askerKp.publicKey, direction: "inbound" });
  expect(await oldWireHello(port, askerKp)).toEqual({ closed: true, bytes: 0 });
  // It stays at 1 (status names it), and the first v2 session is what moves it.
  expect(h.index.getLanPeerByPubkey(askerKp.publicKey)?.proto_version).toBe(1);
});
