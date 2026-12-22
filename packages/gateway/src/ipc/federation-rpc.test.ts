import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { federationConsent } from "../federation/consent-broker.ts";
import { InMemoryDiscoveryProvider } from "../federation/discovery.ts";
import { PeerPairing } from "../federation/peer-pairing.ts";
import { LocalIndex } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import type { FederationRpcContext } from "./federation-rpc.ts";
import { dispatchFederationRpc } from "./federation-rpc.ts";
import { generateBoxKeypair } from "./lan-crypto.ts";
import { setupFederationRpcTests } from "./testing/federation-rpc.test-helpers.ts";

const { ctx } = setupFederationRpcTests();

test("federation.discover lists provider peers; federation.peers lists paired peers", async () => {
  const disc = await dispatchFederationRpc("federation.discover", {}, ctx());
  expect(disc.kind).toBe("hit");
  if (disc.kind === "hit") {
    expect((disc.value as { peers: unknown[] }).peers).toHaveLength(1);
  }
  const peers = await dispatchFederationRpc("federation.peers", {}, ctx());
  expect(peers.kind).toBe("hit");
});

test("namespace.publish then unknown method miss", async () => {
  const pub = await dispatchFederationRpc(
    "federation.namespace.publish",
    { name: "project:zurich", filters: [{ kind: "type", value: "pull_request" }] },
    ctx(),
  );
  expect(pub.kind).toBe("hit");
  const miss = await dispatchFederationRpc("federation.unknown", {}, ctx());
  expect(miss.kind).toBe("miss");
});

test("federation.query with no grant returns the no_grant error shape (wrapped in a hit)", async () => {
  await dispatchFederationRpc(
    "federation.namespace.publish",
    { name: "ns", filters: [{ kind: "type", value: "pull_request" }] },
    ctx(),
  );
  const res = await dispatchFederationRpc(
    "federation.query",
    { peerId: "stranger", namespace: "ns", purpose: "x" },
    ctx(),
  );
  expect(res.kind).toBe("hit");
  if (res.kind === "hit") {
    const v = res.value as { kind: string; error?: string };
    expect(v.kind).toBe("error");
    expect(v.error).toBe("no_grant");
  }
});

test("federation.expertise returns a content-free rank", async () => {
  const res = await dispatchFederationRpc(
    "federation.expertise",
    { query: "auth bug", purpose: "who-knows" },
    ctx(),
  );
  expect(res.kind).toBe("hit");
  if (res.kind === "hit") {
    expect(Object.keys(res.value as object)).toEqual(["rank"]);
  }
});

test("namespace.grant then revoke invalidates and returns ok", async () => {
  await dispatchFederationRpc(
    "federation.namespace.publish",
    { name: "ns", filters: [{ kind: "type", value: "pull_request" }] },
    ctx(),
  );
  const g = await dispatchFederationRpc(
    "federation.namespace.grant",
    { namespace: "ns", peerId: "peerA", role: "viewer", standingConsent: true },
    ctx(),
  );
  expect(g.kind).toBe("hit");
  const r = await dispatchFederationRpc(
    "federation.namespace.revoke",
    { namespace: "ns", peerId: "peerA" },
    ctx(),
  );
  expect(r.kind).toBe("hit");
});

test("missing required param throws a FederationRpcError (invalid params)", async () => {
  await expect(
    dispatchFederationRpc("federation.namespace.publish", { filters: [] }, ctx()),
  ).rejects.toThrow();
});

test("federation.pair throws 'not wired' when no outbound handshake is configured", async () => {
  await expect(
    dispatchFederationRpc(
      "federation.pair",
      { host: "gateway-b.test", port: 7475, code: "abc" },
      ctx(),
    ),
  ).rejects.toThrow(/not wired/);
});

test("federation.query with a non-standing grant and no broker response times out", async () => {
  // Broker broadcast is a no-op (reset by afterEach); query-gate's own timeout (1000ms) fires first,
  // producing timeout_waiting_for_consent. Broker TTL is consentTimeoutMs+5000 = 6000ms — longer —
  // so the gate's timer wins.
  const c = ctx();
  await dispatchFederationRpc(
    "federation.namespace.publish",
    { name: "ns-consent", filters: [{ kind: "type", value: "pull_request" }] },
    c,
  );
  await dispatchFederationRpc(
    "federation.namespace.grant",
    { namespace: "ns-consent", peerId: "peer-consent-1", role: "viewer", standingConsent: false },
    c,
  );
  const res = await dispatchFederationRpc(
    "federation.query",
    { peerId: "peer-consent-1", namespace: "ns-consent", purpose: "review" },
    c,
  );
  expect(res.kind).toBe("hit");
  if (res.kind === "hit") {
    const v = res.value as { kind: string; error?: string };
    expect(v.kind).toBe("error");
    expect(v.error).toBe("timeout_waiting_for_consent");
  }
});

test("requireString rejects an empty string", async () => {
  await expect(
    dispatchFederationRpc(
      "federation.namespace.publish",
      { name: "", filters: [{ kind: "type", value: "pull_request" }] },
      ctx(),
    ),
  ).rejects.toThrow(/non-empty string/);
});

test("parseFilters rejects a bad filter kind", async () => {
  await expect(
    dispatchFederationRpc(
      "federation.namespace.publish",
      { name: "ns-badkind", filters: [{ kind: "nope", value: "x" }] },
      ctx(),
    ),
  ).rejects.toThrow();
});

test("namespace.grant rejects an unknown role", async () => {
  await dispatchFederationRpc(
    "federation.namespace.publish",
    { name: "ns-role", filters: [{ kind: "type", value: "pull_request" }] },
    ctx(),
  );
  await expect(
    dispatchFederationRpc(
      "federation.namespace.grant",
      { namespace: "ns-role", peerId: "peer-role-1", role: "superadmin", standingConsent: false },
      ctx(),
    ),
  ).rejects.toThrow();
});

test("federation.consentRespond resolves and reports matched=false for an unknown id", async () => {
  const c = ctx();
  const out = await dispatchFederationRpc(
    "federation.consentRespond",
    { requestId: "x", approved: true },
    c,
  );
  expect(out.kind).toBe("hit");
  expect((out as { kind: "hit"; value: { ok: boolean; matched: boolean } }).value.matched).toBe(
    false,
  );
});

test("federation.query blocks then unblocks on consent approve via the broker", async () => {
  // Wire the broker so it auto-approves the first consent request via queueMicrotask.
  federationConsent.setBroadcast((_m, params) => {
    const rid = (params as { requestId: string }).requestId;
    queueMicrotask(() => federationConsent.respond(rid, true));
  });
  const c = ctx(); // consentTimeoutMs: 1000
  await dispatchFederationRpc(
    "federation.namespace.publish",
    { name: "ns-c7", filters: [{ kind: "type", value: "pull_request" }] },
    c,
  );
  await dispatchFederationRpc(
    "federation.namespace.grant",
    { namespace: "ns-c7", peerId: "peer:z", role: "viewer", standingConsent: false },
    c,
  );
  const out = await dispatchFederationRpc(
    "federation.query",
    { peerId: "peer:z", namespace: "ns-c7", purpose: "p" },
    c,
  );
  // Approved → answered (possibly empty items, but a hit not a wire error)
  expect(out.kind).toBe("hit");
  if (out.kind === "hit") {
    const v = out.value as { kind: string };
    expect(v.kind).toBe("ok");
  }
});

// ---------------------------------------------------------------------------
// B3b branch-coverage additions — residual guard arms
// ---------------------------------------------------------------------------

// line 86: asRecord null TRUE → object expected
test("asRecord: null params rejects with 'object expected' (line 86 null arm)", async () => {
  const nullParam: unknown = null;
  await expect(
    dispatchFederationRpc("federation.consentRespond", nullParam, ctx()),
  ).rejects.toThrow(/object expected/);
});

// line 129: parseFilters !Array.isArray TRUE → filters[]
test("parseFilters: non-array filters rejects (line 129 !isArray arm)", async () => {
  await expect(
    dispatchFederationRpc(
      "federation.namespace.publish",
      { name: "ns-filtertype", filters: "nope" },
      ctx(),
    ),
  ).rejects.toThrow(/filters/);
});

// line 164: requireAskTarget row === undefined TRUE → ERR_UNKNOWN_PEER (peer absent entirely)
test("federation.ask: unknown peer (absent from index) rejects ERR_UNKNOWN_PEER (line 164 row-absent arm)", async () => {
  const emptyDb = new Database(":memory:");
  runIndexedSchemaMigrations(emptyDb, 33);
  const emptyIndex = new LocalIndex(emptyDb);
  const selfKp = generateBoxKeypair();
  const askCtx: FederationRpcContext = {
    db: emptyDb,
    consentTimeoutMs: 200,
    notify: () => {},
    discovery: new InMemoryDiscoveryProvider(),
    pairing: new PeerPairing(emptyIndex),
    index: emptyIndex,
    selfIdentity: selfKp,
  };
  try {
    await expect(
      dispatchFederationRpc(
        "federation.ask",
        { peerId: "peer:ghost", namespace: "ns", purpose: "p" },
        askCtx,
      ),
    ).rejects.toThrow(/ERR_UNKNOWN_PEER/);
  } finally {
    emptyIndex.close();
  }
});

// line 191: federation.pair port default (typeof rec["port"] !== "number") → 7475 then throws "not wired"
test("federation.pair: missing port defaults to 7475 and propagates 'not wired' (line 191 default-port arm)", async () => {
  // No port supplied → the FALSE arm runs (defaults to 7475), then initiatePair throws "not wired".
  await expect(
    dispatchFederationRpc("federation.pair", { host: "gateway-b.test", code: "xyz" }, ctx()),
  ).rejects.toThrow(/not wired/);
});

// line 240: federation.query identityGuard defined → identity spread executes
test("federation.query: identityGuard defined — identity spread executes (line 240 identity arm)", async () => {
  const c: FederationRpcContext = {
    ...ctx(),
    consentTimeoutMs: 200,
    identityGuard: { enabled: true, isOperatorValid: () => true },
  };
  await dispatchFederationRpc(
    "federation.namespace.publish",
    { name: "ns-idguard", filters: [{ kind: "type", value: "pull_request" }] },
    c,
  );
  // no_grant path: the identity spread executed; gate returns an error shape (still a hit)
  const res = await dispatchFederationRpc(
    "federation.query",
    { peerId: "peer:idguard", namespace: "ns-idguard", purpose: "p" },
    c,
  );
  expect(res.kind).toBe("hit");
});

// line 261: federation.auditExport identityGuard defined → identity spread executes
test("federation.auditExport: identityGuard defined — identity spread executes (line 261 identity arm)", async () => {
  const c: FederationRpcContext = {
    ...ctx(),
    consentTimeoutMs: 200,
    identityGuard: { enabled: true, isOperatorValid: () => true },
  };
  await dispatchFederationRpc(
    "federation.namespace.publish",
    { name: "ns-ax-idguard", filters: [{ kind: "type", value: "pull_request" }] },
    c,
  );
  // no_grant path: the identity spread executed; gate returns an error shape (still a hit)
  const res = await dispatchFederationRpc(
    "federation.auditExport",
    { peerId: "peer:axidguard", namespace: "ns-ax-idguard", purpose: "audit" },
    c,
  );
  expect(res.kind).toBe("hit");
});

// line 317: federation.consentRespond approved non-boolean TRUE → rejects
test("federation.consentRespond: non-boolean approved rejects (line 317 non-bool arm)", async () => {
  await expect(
    dispatchFederationRpc("federation.consentRespond", { requestId: "x", approved: "yes" }, ctx()),
  ).rejects.toThrow(/approved must be a boolean/);
});

// line 400: federation.invoke teamVault undefined → ERR_TEAMVAULT_UNAVAILABLE
test("federation.invoke: no teamVault rejects ERR_TEAMVAULT_UNAVAILABLE (line 400 tv-undefined arm)", async () => {
  await expect(
    dispatchFederationRpc(
      "federation.invoke",
      { peerId: "p", entry: "e", toolId: "t", purpose: "q" },
      ctx(), // ctx() has no teamVault
    ),
  ).rejects.toThrow(/ERR_TEAMVAULT_UNAVAILABLE/);
});

// line 429: federation.quorumRespond non-boolean TRUE → rejects
test("federation.quorumRespond: non-boolean approved rejects (line 429 non-bool arm)", async () => {
  await expect(
    dispatchFederationRpc(
      "federation.quorumRespond",
      { requestId: "r", peerId: "p", approved: 1 },
      ctx(),
    ),
  ).rejects.toThrow(/approved must be a boolean/);
});

// line 442: federation.approvalRespond non-boolean TRUE → rejects; and boolean TRUE + unknown id → matched:false
test("federation.approvalRespond: non-boolean rejected; boolean + unknown id returns matched:false (line 442 both arms)", async () => {
  // Non-boolean arm:
  await expect(
    dispatchFederationRpc(
      "federation.approvalRespond",
      { requestId: "r", peerId: "p", approved: "x" },
      ctx(),
    ),
  ).rejects.toThrow(/approved must be a boolean/);

  // Boolean arm — unknown requestId → matched:false:
  const res = await dispatchFederationRpc(
    "federation.approvalRespond",
    { requestId: "unknown-req", peerId: "p", approved: true },
    ctx(),
  );
  expect(res.kind).toBe("hit");
  if (res.kind === "hit") {
    const v = res.value as { ok: boolean; matched: boolean };
    expect(v.ok).toBe(true);
    expect(v.matched).toBe(false);
  }
});

// lines 459 + 473: federation.requestApproval — delegateApproval absent (nullish default → false)
// and delegateApproval present → true
test("federation.requestApproval: absent delegateApproval → approved:false; present → approved:true (lines 459+473)", async () => {
  // (a) No delegateApproval wired → nullish default ?? (async () => false) → approved:false
  const resA = await dispatchFederationRpc(
    "federation.requestApproval",
    { peerId: "peer:owner", actionType: "file.read" },
    ctx(), // no delegateApproval
  );
  expect(resA.kind).toBe("hit");
  if (resA.kind === "hit") {
    const v = resA.value as { approved: boolean };
    expect(v.approved).toBe(false);
  }

  // (b) delegateApproval always returns true → approved:true
  const ctxWithDelegate: FederationRpcContext = {
    ...ctx(),
    delegateApproval: async () => true,
  };
  const resB = await dispatchFederationRpc(
    "federation.requestApproval",
    { peerId: "peer:owner", actionType: "file.read" },
    ctxWithDelegate,
  );
  expect(resB.kind).toBe("hit");
  if (resB.kind === "hit") {
    const v = resB.value as { approved: boolean };
    expect(v.approved).toBe(true);
  }
});
