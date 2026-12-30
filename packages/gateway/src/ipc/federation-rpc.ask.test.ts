import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { bytesToHex } from "@noble/hashes/utils.js";
import { InMemoryDiscoveryProvider } from "../federation/discovery.ts";
import { buildFederationLanServer } from "../federation/federation-server.ts";
import { PeerPairing } from "../federation/peer-pairing.ts";
import { LocalIndex } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { dispatchFederationRpc, type FederationRpcContext } from "./federation-rpc.ts";
import { generateBoxKeypair } from "./lan-crypto.ts";
import { OWNER, setupFederationRpcTests } from "./testing/federation-rpc.test-helpers.ts";

const { ctx } = setupFederationRpcTests();

test("federation.ask throws ASKER_UNAVAILABLE when index/identity not wired", async () => {
  await expect(
    dispatchFederationRpc("federation.ask", { peerId: "x", namespace: "ns", purpose: "p" }, ctx()),
  ).rejects.toThrow(/ERR_FEDERATION_ASKER_UNAVAILABLE/);
});

test("federation.askExpertise throws ASKER_UNAVAILABLE when index/identity not wired", async () => {
  await expect(
    dispatchFederationRpc(
      "federation.askExpertise",
      { peerId: "x", query: "q", purpose: "p" },
      ctx(),
    ),
  ).rejects.toThrow(/ERR_FEDERATION_ASKER_UNAVAILABLE/);
});

test("federation.ask throws UNKNOWN_PEER for a peer with no host/port", async () => {
  const peerDb = new Database(":memory:");
  runIndexedSchemaMigrations(peerDb, 33);
  const peerIndex = new LocalIndex(peerDb);
  const selfKp = generateBoxKeypair();
  // inbound-only peer: hostIp present but hostPort omitted → host_port = null → guard fires
  peerIndex.addLanPeer({
    peerId: "peer:nohost",
    peerPubkey: new Uint8Array(32).fill(9),
    direction: "inbound",
    hostIp: "127.0.0.1",
  });
  const askCtx: FederationRpcContext = {
    db: peerDb,
    consentTimeoutMs: 1000,
    caller: OWNER,
    notify: () => {},
    discovery: new InMemoryDiscoveryProvider(),
    pairing: new PeerPairing(peerIndex),
    index: peerIndex,
    selfIdentity: selfKp,
  };
  try {
    await expect(
      dispatchFederationRpc(
        "federation.ask",
        { peerId: "peer:nohost", namespace: "ns", purpose: "p" },
        askCtx,
      ),
    ).rejects.toThrow(/ERR_UNKNOWN_PEER/);
  } finally {
    peerIndex.close();
  }
});

test("federation.ask sends the query over the wire to a paired peer and returns its answer", async () => {
  const peerIdFor = (pub: Uint8Array) => `peer:${bytesToHex(pub.subarray(0, 8))}`;

  // Build a local FederationRpcContext for a given (db, index), optionally asker-wired.
  const makeCtx = (
    ctxDb: Database,
    ctxIndex: LocalIndex,
    asker?: { index: LocalIndex; selfIdentity: ReturnType<typeof generateBoxKeypair> },
  ): FederationRpcContext => ({
    db: ctxDb,
    consentTimeoutMs: 1000,
    caller: OWNER,
    notify: () => {},
    discovery: new InMemoryDiscoveryProvider(),
    pairing: new PeerPairing(ctxIndex),
    ...(asker === undefined ? {} : { index: asker.index, selfIdentity: asker.selfIdentity }),
  });

  // --- Responder B ---
  const bDb = new Database(":memory:");
  runIndexedSchemaMigrations(bDb, LocalIndex.SCHEMA_VERSION);
  const bIndex = new LocalIndex(bDb);
  bDb.run(`INSERT INTO item (id,service,type,external_id,title,body_preview,modified_at,synced_at,metadata)
           VALUES ('github:pr1','github','pull_request','pr1','Fix auth','body1',10,1,'{}')`);
  const bIdentity = generateBoxKeypair();
  const askerKp = generateBoxKeypair();
  // B knows the asker as an inbound peer (so the hello handshake authenticates A):
  bIndex.addLanPeer({
    peerId: peerIdFor(askerKp.publicKey),
    peerPubkey: askerKp.publicKey,
    direction: "inbound",
    hostIp: "127.0.0.1",
  });
  const bBuilt = buildFederationLanServer({
    db: bDb,
    index: bIndex,
    identity: bIdentity,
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
  await bBuilt.lanServer.start();
  const bPort = bBuilt.lanServer.listenAddr()?.port as number;

  // On B: publish a namespace and grant the AUTHENTICATED asker peerId a STANDING viewer grant.
  const bCtx = makeCtx(bDb, bIndex);
  await dispatchFederationRpc(
    "federation.namespace.publish",
    { name: "ns-ask", filters: [{ kind: "type", value: "pull_request" }] },
    bCtx,
  );
  await dispatchFederationRpc(
    "federation.namespace.grant",
    {
      namespace: "ns-ask",
      peerId: peerIdFor(askerKp.publicKey),
      role: "viewer",
      standingConsent: true,
    },
    bCtx,
  );

  // --- Asker A ---
  const aDb = new Database(":memory:");
  runIndexedSchemaMigrations(aDb, LocalIndex.SCHEMA_VERSION);
  const aIndex = new LocalIndex(aDb);
  // A knows B as an outbound peer (host/port/pubkey):
  aIndex.addLanPeer({
    peerId: peerIdFor(bIdentity.publicKey),
    peerPubkey: bIdentity.publicKey,
    direction: "outbound",
    hostIp: "127.0.0.1",
    hostPort: bPort,
  });
  const aCtx = makeCtx(aDb, aIndex, { index: aIndex, selfIdentity: askerKp });

  try {
    const res = await dispatchFederationRpc(
      "federation.ask",
      { peerId: peerIdFor(bIdentity.publicKey), namespace: "ns-ask", purpose: "review" },
      aCtx,
    );
    expect(res.kind).toBe("hit");
    const answer = (res as { value: { kind: string; response?: { items: unknown[] } } }).value;
    expect(answer.kind).toBe("ok");
    expect((answer.response?.items.length ?? 0) >= 1).toBe(true);
  } finally {
    await bBuilt.lanServer.stop();
    bIndex.close();
    aIndex.close();
  }
});

// ---------------------------------------------------------------------------
// federation.ask — asker-side V38 KnownNamespaceStore cache recording (Task 10).
// Records (peerId, namespace) ONLY on a kind:"ok" answer; skips on kind:"error".
// Uses the sendOverWire DI seam so the test never needs a live LAN server.
// ---------------------------------------------------------------------------

test("federation.ask records the namespace on a successful (kind ok) answer", async () => {
  const askDb = new Database(":memory:");
  runIndexedSchemaMigrations(askDb, 38);
  const askIndex = new LocalIndex(askDb);
  const selfKp = generateBoxKeypair();
  const peerPubkey = new Uint8Array(32).fill(7);
  const peerId = "peer:ns-cache-ok";
  askIndex.addLanPeer({
    peerId,
    peerPubkey,
    direction: "outbound",
    hostIp: "127.0.0.1",
    hostPort: 7475,
  });
  const askCtx: FederationRpcContext = {
    db: askDb,
    consentTimeoutMs: 1000,
    caller: OWNER,
    notify: () => {},
    discovery: new InMemoryDiscoveryProvider(),
    pairing: new PeerPairing(askIndex),
    index: askIndex,
    selfIdentity: selfKp,
    sendOverWire: async () => ({ kind: "ok", response: { items: [] } }),
  };
  await dispatchFederationRpc(
    "federation.ask",
    { peerId, namespace: "project:zurich", purpose: "p" },
    askCtx,
  );
  const rows = askDb.query("SELECT namespace FROM federation_known_namespaces").all();
  expect(rows).toEqual([{ namespace: "project:zurich" }]);
  askIndex.close();
});

test("federation.ask does NOT record on a kind error answer", async () => {
  const askDb = new Database(":memory:");
  runIndexedSchemaMigrations(askDb, 38);
  const askIndex = new LocalIndex(askDb);
  const selfKp = generateBoxKeypair();
  const peerPubkey = new Uint8Array(32).fill(8);
  const peerId = "peer:ns-cache-err";
  askIndex.addLanPeer({
    peerId,
    peerPubkey,
    direction: "outbound",
    hostIp: "127.0.0.1",
    hostPort: 7475,
  });
  const askCtx: FederationRpcContext = {
    db: askDb,
    consentTimeoutMs: 1000,
    caller: OWNER,
    notify: () => {},
    discovery: new InMemoryDiscoveryProvider(),
    pairing: new PeerPairing(askIndex),
    index: askIndex,
    selfIdentity: selfKp,
    sendOverWire: async () => ({ kind: "error", error: "no_grant" }),
  };
  await dispatchFederationRpc(
    "federation.ask",
    { peerId, namespace: "denied:ns", purpose: "p" },
    askCtx,
  );
  const rows = askDb.query("SELECT COUNT(*) AS n FROM federation_known_namespaces").get() as {
    n: number;
  };
  expect(rows.n).toBe(0);
  askIndex.close();
});
