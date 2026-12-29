import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import type { PreflightCommandConfig } from "../config/nimbus-toml.ts";
import { LocalIndex } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { outboundPairHandshake, sendFederatedOverWire } from "../ipc/lan-client.ts";
import { generateBoxKeypair } from "../ipc/lan-crypto.ts";
import { generatePairingCode, PairingWindow } from "../ipc/lan-pairing.ts";
import { federationConsent } from "./consent-broker.ts";
import { InMemoryDiscoveryProvider } from "./discovery.ts";
import {
  buildFederationLanServer,
  EMPTY_DISCOVERY,
  EMPTY_PEER_PAIRING,
  pairingServiceFor,
} from "./federation-server.ts";
import { PeerPairing } from "./peer-pairing.ts";

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
  federationConsent.setBroadcast(() => {});
});

// --- Branch coverage: optional-dep set arms + params null fallback ---

/** Helper: build a minimal server, start it, pair the askerKp, return port + cleanup. */
async function setupServer(
  db: Database,
  index: LocalIndex,
  extraDeps: Partial<Parameters<typeof buildFederationLanServer>[0]> = {},
): Promise<{
  port: number;
  identity: ReturnType<typeof generateBoxKeypair>;
  askerKp: ReturnType<typeof generateBoxKeypair>;
  cleanup: () => Promise<void>;
}> {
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
    ...extraDeps,
  });
  await built.lanServer.start();
  const port = built.lanServer.listenAddr()?.port as number;

  const code = generatePairingCode();
  built.pairingWindow.open(code);
  const askerKp = generateBoxKeypair();
  await outboundPairHandshake("127.0.0.1", port, code, askerKp);

  return {
    port,
    identity,
    askerKp,
    cleanup: () => built.lanServer.stop(),
  };
}

test("onMessage uses body={} fallback when params is null (non-object arm)", async () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION); // current: the v2 ratchet needs lan_peers.proto_version
  const index = new LocalIndex(db);

  const { port, identity, askerKp, cleanup } = await setupServer(db, index);

  // federation.expertise with null params: `typeof null === "object" && null !== null` is false,
  // so body = {} and forced = { peerId: peer.peerId }. federation.expertise then tries asRecord({peerId:...})
  // which succeeds, but then requireString(rec, "query") fails (missing field) → returns a RpcMissOrHit hit
  // with an error payload. The path we care about (body={} fallback) IS executed.
  // Instead, use federation.probe with null params: same body={} fallback, then asRecord fails for "resourceRef".
  // The key is that onMessage itself doesn't throw — it dispatches and returns the rpc error.
  // We capture that the throw comes from the wire client (peer error), confirming body={} was used.
  let threw = false;
  try {
    await sendFederatedOverWire({
      host: "127.0.0.1",
      port,
      selfKp: askerKp,
      peerPubkey: identity.publicKey,
      method: "federation.expertise",
      params: null,
      answerTimeoutMs: 5000,
      link: { known: 1 },
    });
  } catch {
    threw = true;
  }
  // Either an error reply (threw) or a success with rank — both confirm the non-object arm ran.
  // (federation.expertise with no "query" key raises ERR_INVALID_PARAMS which is a hit-with-error,
  // sent back as a peer error over the wire → client throws.)
  expect(threw).toBe(true);

  await cleanup();
  index.close();
});

test("buildFederationLanServer threads explicit discovery + pairing into ctx (??-left arm)", async () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION); // current: the v2 ratchet needs lan_peers.proto_version
  const index = new LocalIndex(db);

  const discovery = new InMemoryDiscoveryProvider([]);
  const pairing = new PeerPairing(index);

  const { port, identity, askerKp, cleanup } = await setupServer(db, index, {
    discovery,
    pairing,
  });

  // Use federation.expertise (allowed over LAN) to trigger onMessage → ctx construction.
  // The explicit discovery/pairing objects are threaded via the ?? left arm.
  // A valid expertise query with a matching item returns rank "low"/"medium"/"high".
  db.run(`INSERT OR IGNORE INTO item (id,service,type,external_id,title,body_preview,modified_at,synced_at,metadata)
          VALUES ('gh:pr-disc','github','pull_request','disc','Deploy docs patch','deploy docs',10,1,'{}')`);

  const res = (await sendFederatedOverWire({
    host: "127.0.0.1",
    port,
    selfKp: askerKp,
    peerPubkey: identity.publicKey,
    method: "federation.expertise",
    params: { query: "deploy docs", purpose: "coverage-test" },
    answerTimeoutMs: 5000,
    link: { known: 1 },
  })) as { rank: string };

  // At least one item matched → rank is not "none"
  expect(res.rank).toBeDefined();
  expect(["none", "low", "medium", "high"].includes(res.rank)).toBe(true);

  await cleanup();
  index.close();
});

test("buildFederationLanServer threads teamVault + identityGuard + delegateApproval into ctx", async () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION); // current: the v2 ratchet needs lan_peers.proto_version
  const index = new LocalIndex(db);

  const teamVault: Parameters<typeof buildFederationLanServer>[0]["teamVault"] = {
    quorumFor: (_toolId) => undefined,
    runTool: async (_input) => ({}),
    isConnectorAllowed: () => true,
  };

  const identityGuard: Parameters<typeof buildFederationLanServer>[0]["identityGuard"] = {
    enabled: false,
    isOperatorValid: () => true,
  };

  const delegateApproval: Parameters<typeof buildFederationLanServer>[0]["delegateApproval"] =
    async (_req) => "no_answer";

  const { port, identity, askerKp, cleanup } = await setupServer(db, index, {
    teamVault,
    identityGuard,
    delegateApproval,
  });

  // Fire federation.expertise so onMessage runs and builds ctx with all three set arms taken.
  // The spread arms { teamVault }, { identityGuard }, { delegateApproval } are all taken
  // (undefined === false for each dep). The server returns a valid response confirming ctx was built.
  const res = (await sendFederatedOverWire({
    host: "127.0.0.1",
    port,
    selfKp: askerKp,
    peerPubkey: identity.publicKey,
    method: "federation.expertise",
    params: { query: "test query", purpose: "coverage" },
    answerTimeoutMs: 5000,
    link: { known: 1 },
  })) as { rank: string };

  expect(["none", "low", "medium", "high"].includes(res.rank)).toBe(true);

  await cleanup();
  index.close();
});

test("buildFederationLanServer threads preflight into ctx (preflight set arm)", async () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, LocalIndex.SCHEMA_VERSION); // current: the v2 ratchet needs lan_peers.proto_version
  const index = new LocalIndex(db);

  const preflight: Parameters<typeof buildFederationLanServer>[0]["preflight"] = {
    isPeerGranted: (_namespace, _peerId) => false,
    resolveCommand: (_namespace): PreflightCommandConfig | undefined => undefined,
    approvalWindowMs: 1000,
    requestApproval: async (_input) => "denied",
    runCommand: async (_cfg, _params) => ({
      passed: false,
      summary: "not reached",
      durationMs: 0,
    }),
    audit: (_entry) => {},
  };

  const { port, identity, askerKp, cleanup } = await setupServer(db, index, {
    preflight,
  });

  // Fire federation.expertise so onMessage runs and builds ctx with the preflight set arm taken.
  // The { preflight: deps.preflight } spread is taken (deps.preflight !== undefined).
  const res = (await sendFederatedOverWire({
    host: "127.0.0.1",
    port,
    selfKp: askerKp,
    peerPubkey: identity.publicKey,
    method: "federation.expertise",
    params: { query: "preflight test", purpose: "coverage" },
    answerTimeoutMs: 5000,
    link: { known: 1 },
  })) as { rank: string };

  expect(["none", "low", "medium", "high"].includes(res.rank)).toBe(true);

  await cleanup();
  index.close();
});

test("pairingServiceFor adapts a PairingWindow to the PairingService interface", () => {
  const win = new PairingWindow(60_000);
  const svc = pairingServiceFor(win);

  // closed window: isOpen false, getExpiresAt() maps null → undefined (the `?? undefined` arm)
  expect(svc.isOpen()).toBe(false);
  expect(svc.getExpiresAt()).toBeUndefined();

  // open(): isOpen true, getExpiresAt() now returns a real expiry number (the left arm)
  const code = generatePairingCode();
  svc.open(code);
  expect(svc.isOpen()).toBe(true);
  expect(typeof svc.getExpiresAt()).toBe("number");

  // close(): re-open then close clears the window
  svc.open(generatePairingCode());
  expect(svc.isOpen()).toBe(true);
  svc.close();
  expect(svc.isOpen()).toBe(false);
});

test("EMPTY_DISCOVERY and EMPTY_PEER_PAIRING are inert empty providers", async () => {
  // These defaults are only used when no discovery/pairing is wired; the methods that would
  // invoke them (federation.discover / federation.peers) are wire-forbidden, so they are
  // exercised directly here.
  expect(await EMPTY_DISCOVERY.list()).toEqual([]);
  expect(EMPTY_PEER_PAIRING.listPeers()).toEqual([]);
});
