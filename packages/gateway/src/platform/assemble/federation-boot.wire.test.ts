/**
 * `bootFederationIntoIpcOpts` over a real loopback wire: a second gateway (A, a box keypair and its
 * own index) pairs with the booted one (B) and calls it, so the closures the boot hands the LAN
 * server (preflight, delegated approval, purge, share receive, the operator-validity guard) run as
 * they do in production. Nothing is mocked but the owner's answers, which the test gives through the
 * same broker singletons the owner's CLI answers.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex } from "@noble/hashes/utils.js";
import nacl from "tweetnacl";
import { delegatedApprovalBroker } from "../../engine/delegated-approval-broker.ts";
import { quorumCoordinator } from "../../engine/quorum/quorum-singleton.ts";
import { federationConsent } from "../../federation/consent-broker.ts";
import { loadOrCreateFederationIdentity } from "../../federation/federation-identity.ts";
import { buildFederationLanServer } from "../../federation/federation-server.ts";
import { NamespaceStore } from "../../federation/namespace-store.ts";
import { preflightConsent } from "../../federation/preflight-consent-broker.ts";
import { RAISE_TEAM_REQUEST, VOTE } from "../../federation/testing/team-requests.test-helpers.ts";
import { IdentityStore } from "../../identity/identity-store.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { type BoxKeypair, generateBoxKeypair } from "../../ipc/lan-crypto.ts";
import { generatePairingCode } from "../../ipc/lan-pairing.ts";
import { buildShareFile, type ShareBody, type ShareFile } from "../../share/share-format.ts";
import { forwardShare } from "../../share/share-forward.ts";
import {
  drainPending,
  insertReceivedShare,
  listReceivedShares,
} from "../../share/share-inbox-store.ts";
import { TeamVaultStore } from "../../teamvault/team-vault-store.ts";
import {
  type FederationWire,
  type IdentityRef,
  openFederationWire,
  peerIdFor,
} from "./testing/federation-wire.test-helpers.ts";

const ISSUER = "https://idp.example.com";
const NS = "project:zurich";

let w: FederationWire;
beforeEach(async () => {
  w = await openFederationWire();
});
afterEach(() => w.close());

function signedShare(): ShareFile {
  const seed = new Uint8Array(32).fill(7);
  const pubkeyB64 = Buffer.from(nacl.sign.keyPair.fromSeed(seed).publicKey).toString("base64");
  const body: ShareBody = {
    kind: "transcript",
    sessionId: "s1",
    createdAt: Date.now(),
    expiresAt: null,
    redactionSet: [],
    origin: { label: "gateway-a", pubkey: pubkeyB64 },
    turns: [{ role: "user", text: "hello", timestamp: Date.now() }],
    toolCalls: [],
  };
  return buildShareFile(body, Buffer.from(seed).toString("base64"), pubkeyB64);
}

/** B's identity boots after its federation did, with a sign-in that is valid now. */
function signIn(): IdentityStore {
  const store = new IdentityStore(w.db);
  store.upsertSession({
    issuer: ISSUER,
    externalId: "ext-1",
    email: null,
    validatedAt: 1,
    expiresAt: Date.now() + 60_000,
    status: "active",
  });
  w.holder.current = { store, issuer: ISSUER, graceSeconds: 0 } as unknown as IdentityRef;
  return store;
}

async function until(cond: () => boolean): Promise<void> {
  const start = Date.now();
  while (!cond() && Date.now() - start < 5000) await new Promise((r) => setTimeout(r, 20));
}

describe("share receive (inert, signature-checked)", () => {
  test("a validly signed share from a paired peer is stored as an inert received share", async () => {
    await w.bootB();
    await w.pairA();
    const share = signedShare();
    expect(await w.call("federation.shareReceive", { share })).toEqual({ ok: true });
    const inbox = listReceivedShares(w.db, {});
    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.share.contentHash).toBe(share.contentHash);
  });

  test("a share whose body was altered after signing is refused and nothing is stored", async () => {
    await w.bootB();
    await w.pairA();
    const share = signedShare();
    const forged = { ...share, body: { ...share.body, sessionId: "tampered" } };
    expect(await w.call("federation.shareReceive", { share: forged })).toEqual({
      ok: false,
      reason: "content signature invalid",
    });
    expect(listReceivedShares(w.db, {})).toEqual([]);
  });
});

describe("delegated approval (I20): this gateway answers an owner's routed request", () => {
  test("the local person's answer through the broker is what the owner gets back, and it is audited", async () => {
    await w.bootB();
    const peerId = await w.pairA();
    const questions: unknown[] = [];
    let answer = true;
    delegatedApprovalBroker.setBroadcast((_method, question) => {
      questions.push(question);
      delegatedApprovalBroker.respond((question as { requestId: string }).requestId, answer);
    });
    expect(
      await w.call("federation.requestApproval", { actionType: "slack.message.post" }),
    ).toEqual({
      approved: true,
      outcome: "answered",
    });
    answer = false;
    expect(
      await w.call("federation.requestApproval", { actionType: "slack.message.post" }),
    ).toEqual({
      approved: false,
      outcome: "answered",
    });
    const question = { source: "delegated", peerId, actionType: "slack.message.post" };
    expect(questions).toMatchObject([question, question]);
    expect(w.auditTypes("hitl.delegate.answered")).toHaveLength(2);
  });

  test("while the sign-in here is invalid nobody is asked, and the owner is not told why", async () => {
    await w.bootB(true);
    await w.pairA();
    let asked = 0;
    delegatedApprovalBroker.setBroadcast((_method, question) => {
      asked += 1;
      delegatedApprovalBroker.respond((question as { requestId: string }).requestId, true);
    });
    const ask = () => w.call("federation.requestApproval", { actionType: "slack.message.post" });
    const refused = "ERR_DELEGATE_UNAVAILABLE: this gateway cannot decide for you now";
    await expect(ask()).rejects.toThrow(refused); // the identity has not booted yet
    const store = signIn();
    expect(await ask()).toEqual({ approved: true, outcome: "answered" });
    store.setSessionStatus(ISSUER, "expired");
    await expect(ask()).rejects.toThrow(refused);
    expect(asked).toBe(1);
  });
});

describe("a shared tool (I19)", () => {
  const TOOL = "github_pr_list";
  const invoke = () =>
    w.call("federation.invoke", { entry: "prod", toolId: TOOL, purpose: "release", args: {} });

  beforeEach(async () => {
    await w.bootB();
    const peerId = await w.pairA();
    const vault = new TeamVaultStore(w.db);
    vault.createEntry("prod", "github", "owner");
    vault.grant("prod", peerId, TOOL);
  });

  test("without the entry's own secret no connector is started", async () => {
    await expect(invoke()).rejects.toThrow('entry "prod" is missing required secret for github');
    expect(w.auditTypes("teamvault.invoke")).toEqual(["teamvault.invoke.tool_failed"]);
  });

  test("the org policy's list of connectors is read at each call (I22)", async () => {
    w.blocked.add("github");
    expect(await invoke()).toEqual({ kind: "error", error: "no_grant" });
    expect(w.auditTypes("teamvault.invoke")).toEqual(["teamvault.invoke.connector_blocked"]);
    w.blocked.clear();
    await expect(invoke()).rejects.toThrow("is missing required secret"); // past the list again
  });

  test("a rule for the tool in the enforced policy asks for votes first (I21)", async () => {
    let votes = 0;
    quorumCoordinator.setBroadcast((_method, vote) => {
      votes += 1;
      quorumCoordinator.respond((vote as { requestId: string }).requestId, "self", false);
    });
    w.quorum.set(TOOL, { approvers: 2, windowSeconds: 5 });
    expect(await invoke()).toEqual({ kind: "error", error: "quorum_denied" });
    expect(votes).toBe(1);
    w.quorum.clear();
    await expect(invoke()).rejects.toThrow("is missing required secret");
    expect(votes).toBe(1);
  });
});

describe("who a colleague can answer as", () => {
  test("a vote counts under the name the connection proved, also when it is sent as `self`", async () => {
    await w.bootB();
    await w.pairA();
    const vote = quorumCoordinator.collect({ ...VOTE, approversNeeded: 2 }, { ms: 5_000 });
    const [requestId = "none"] = quorumCoordinator.pendingIds();
    quorumCoordinator.respond(requestId, "self", true);
    expect(
      await w.call("federation.quorumRespond", { requestId, approved: true, peerId: "self" }),
    ).toEqual({ ok: true, matched: true });
    // Two people: this gateway's own and the colleague. As a second `self` it would be one.
    expect((await vote).outcome).toBe("approved");
  });

  test("the questions put to this gateway's own person take no answer from the network", async () => {
    await w.bootB();
    await w.pairA();
    const preflight = RAISE_TEAM_REQUEST["federation.preflightRequest"]?.(5_000);
    const decision = RAISE_TEAM_REQUEST["federation.approvalRequest"]?.(5_000);
    const [requestId = "none"] = preflightConsent.pendingIds();
    const [decisionId = "none"] = delegatedApprovalBroker.pendingIds();
    for (const [method, id] of [
      ["federation.preflightRespond", requestId],
      ["federation.approvalRespond", decisionId],
    ] as const) {
      await expect(w.call(method, { requestId: id, approved: true })).rejects.toThrow(
        /not callable over LAN/,
      );
    }
    // Both still wait for the person here.
    expect(preflightConsent.respond(requestId, false)).toBe(true);
    expect(delegatedApprovalBroker.respond(decisionId, false)).toBe(true);
    expect(await preflight).toBe("denied");
    expect(await decision).toBe("denied");
  });
});

describe("GDPR purge (HITL, signed receipt)", () => {
  async function setup(): Promise<{ aPeerId: string; selfPeerId: string }> {
    await w.bootB();
    const aPeerId = await w.pairA();
    const ns = new NamespaceStore(w.db);
    ns.publish("eng", [{ kind: "service", value: "github" }]);
    ns.grant("eng", aPeerId, "viewer", false);
    const identity = await loadOrCreateFederationIdentity(w.vault);
    return { aPeerId, selfPeerId: `peer:${bytesToHex(identity.publicKey.subarray(0, 8))}` };
  }

  test("an approving owner revokes the asking peer's grants and receives a signed record of the count", async () => {
    const { aPeerId, selfPeerId } = await setup();
    federationConsent.setBroadcast((_m, params) => {
      federationConsent.respond(String((params as { requestId: string }).requestId), true);
    });
    const r = (await w.call("federation.purge", { externalId: "ext-1" })) as {
      kind: string;
      record: { externalId: string; peerId: string; deletedCount: number };
      sig: string;
    };
    expect(r.kind).toBe("ok");
    expect(r.record).toMatchObject({ externalId: "ext-1", peerId: selfPeerId, deletedCount: 1 });
    expect(r.sig.length).toBeGreaterThan(0);
    expect(new NamespaceStore(w.db).getActiveGrant("eng", aPeerId)).toBeUndefined();
  });

  test("a denying owner deletes nothing", async () => {
    const { aPeerId } = await setup();
    federationConsent.setBroadcast((_m, params) => {
      federationConsent.respond(String((params as { requestId: string }).requestId), false);
    });
    expect(await w.call("federation.purge", { externalId: "ext-1" })).toEqual({
      kind: "error",
      error: "purge_denied",
    });
    expect(new NamespaceStore(w.db).getActiveGrant("eng", aPeerId)).toBeDefined();
  });
});

describe("inbound preflight (I24) and the operator-validity guard (I18)", () => {
  const approvals: Array<Record<string, unknown>> = [];

  async function granted(): Promise<string> {
    await w.bootB(false);
    const aPeerId = await w.pairA();
    const ns = new NamespaceStore(w.db);
    ns.publish(NS, [{ kind: "service", value: "github" }]);
    ns.grant(NS, aPeerId, "viewer", true);
    return aPeerId;
  }
  const ask = (ns = NS) =>
    w.call("federation.preflight", {
      namespace: ns,
      ref: "HEAD",
      changedSurface: ["a.ts"],
      purpose: "merge",
    });
  const configure = (ns = NS) =>
    writeFileSync(
      join(w.root, "nimbus.toml"),
      [
        "[lan]",
        'bind = "127.0.0.1"',
        "",
        `[federation.preflight."${ns}"]`,
        'command = "bun"',
        'args = ["--version"]',
      ].join("\n"),
    );

  beforeEach(() => {
    approvals.length = 0;
    preflightConsent.setBroadcast((_m, params) => {
      approvals.push(params as Record<string, unknown>);
      preflightConsent.respond(String((params as { requestId: string }).requestId), false);
    });
  });

  test("a granted namespace with a locally configured command asks the owner, who can decline", async () => {
    await granted();
    configure();
    expect(await ask()).toEqual({ kind: "error", error: "denied" });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ namespace: NS, ref: "HEAD" });
    expect(w.auditTypes("federation.preflight")).toEqual(["federation.preflight.denied"]);
  });

  test("a namespace the peer holds no grant on is refused without asking the owner", async () => {
    await granted();
    configure("project:other");
    expect(await ask("project:other")).toEqual({ kind: "error", error: "no_grant" });
    expect(approvals).toEqual([]);
  });

  test("a granted namespace with no local command is not configured, and the caller cannot supply one", async () => {
    await granted();
    expect(await ask()).toEqual({ kind: "error", error: "not_configured" });
    expect(approvals).toEqual([]);
  });

  test("with identity enabled but not yet booted a peer is refused even with a grant, and is served once the operator session is live", async () => {
    await w.bootB(true);
    const aPeerId = await w.pairA();
    const ns = new NamespaceStore(w.db);
    ns.publish(NS, [{ kind: "service", value: "github" }]);
    ns.grant(NS, aPeerId, "viewer", true);
    configure();

    expect(await ask()).toEqual({ kind: "error", error: "no_grant" });
    expect(approvals).toEqual([]);

    const store = signIn(); // the guard reads the holder at each call
    expect(await ask()).toEqual({ kind: "error", error: "denied" });
    expect(approvals).toHaveLength(1);

    // And a session that has since expired closes it again.
    store.setSessionStatus(ISSUER, "expired");
    expect(await ask()).toEqual({ kind: "error", error: "no_grant" });
    expect(approvals).toHaveLength(1);
  });
});

describe("draining queued forwards when a peer pairs", () => {
  async function peerC(withReceive: boolean): Promise<{
    cKp: BoxKeypair;
    cPort: number;
    cDb: Database;
    open: (code: string) => void;
    stop: () => void;
  }> {
    const cDb = new Database(":memory:");
    runIndexedSchemaMigrations(cDb, CURRENT_SCHEMA_VERSION);
    const cKp = generateBoxKeypair();
    const built = buildFederationLanServer({
      db: cDb,
      index: new LocalIndex(cDb),
      identity: cKp,
      lan: {
        bind: "127.0.0.1",
        port: 0,
        pairingWindowSeconds: 60,
        maxFailedAttempts: 3,
        lockoutSeconds: 60,
      },
      consentTimeoutMs: 100,
      notify: () => {},
      ...(withReceive
        ? {
            receiveShareDeps: {
              now: () => Date.now(),
              storeReceived: (share: ShareFile) =>
                insertReceivedShare(cDb, { share, now: Date.now() }),
            },
          }
        : {}),
    });
    await built.lanServer.start();
    return {
      cKp,
      cPort: built.lanServer.listenAddr()?.port ?? 0,
      cDb,
      open: (code) => built.pairingWindow.open(code),
      stop: () => void built.lanServer.stop(),
    };
  }

  test("a forward queued for a not-yet-paired recipient is delivered once the pairing completes", async () => {
    await w.bootB();
    const c = await peerC(true);
    w.stops.push(c.stop);
    const recipient = Buffer.from(c.cKp.publicKey).toString("base64");
    const share = signedShare();
    w.ipcOpts.federationForwardShareDeps?.queuePending(recipient, share);

    const code = generatePairingCode();
    c.open(code);
    await w.ipcOpts.federationPairing?.initiatePair("127.0.0.1", c.cPort, code);
    await until(() => listReceivedShares(c.cDb, {}).length > 0);

    expect(listReceivedShares(c.cDb, {}).map((r) => r.share.contentHash)).toEqual([
      share.contentHash,
    ]);
    // Delivered rows are kept for audit but never drained again.
    await until(() => drainPending(w.db, recipient).length === 0);
    expect(drainPending(w.db, recipient)).toEqual([]);
  });

  test("a delivery the recipient refuses stays queued for the next pairing or online event", async () => {
    await w.bootB();
    const c = await peerC(false); // no receive deps: the recipient answers with an error
    w.stops.push(c.stop);
    const recipient = Buffer.from(c.cKp.publicKey).toString("base64");
    w.ipcOpts.federationForwardShareDeps?.queuePending(recipient, signedShare());

    const code = generatePairingCode();
    c.open(code);
    await w.ipcOpts.federationPairing?.initiatePair("127.0.0.1", c.cPort, code);
    await new Promise((r) => setTimeout(r, 300));
    expect(drainPending(w.db, recipient)).toHaveLength(1);
  });

  test("a share this gateway received goes on to a third gateway with one hop added", async () => {
    await w.bootB();
    await w.pairA();
    const share = signedShare();
    expect(await w.call("federation.shareReceive", { share })).toEqual({ ok: true });
    const c = await peerC(true);
    w.stops.push(c.stop);
    const code = generatePairingCode();
    c.open(code);
    await w.ipcOpts.federationPairing?.initiatePair("127.0.0.1", c.cPort, code);

    const deps = w.ipcOpts.federationForwardShareDeps;
    if (deps === undefined) throw new Error("forward deps should be wired");
    const out = await forwardShare(
      {
        contentHash: share.contentHash,
        recipientPubkey: Buffer.from(c.cKp.publicKey).toString("base64"),
      },
      { ...deps, requestApproval: async () => true },
    );

    expect(out).toEqual({ status: "ok", delivered: true, contentHash: share.contentHash });
    const [got] = listReceivedShares(c.cDb, {});
    expect(got).toMatchObject({
      contentHash: share.contentHash,
      originLabel: "gateway-a",
      hops: 1,
    });
  });

  test("an owner-approved forward to a paired peer is delivered over the wire", async () => {
    await w.bootB();
    const c = await peerC(true);
    w.stops.push(c.stop);
    const code = generatePairingCode();
    c.open(code);
    await w.ipcOpts.federationPairing?.initiatePair("127.0.0.1", c.cPort, code);
    const peer = w.ipcOpts.federationForwardShareDeps?.lookupPeer(
      Buffer.from(c.cKp.publicKey).toString("base64"),
    );
    expect(peer).toMatchObject({ host: "127.0.0.1", port: c.cPort });
    const share = signedShare();
    expect(await w.ipcOpts.shareDeliverToPeer?.(share, peerIdFor(c.cKp.publicKey))).toBe(true);
    expect(listReceivedShares(c.cDb, {}).map((r) => r.share.contentHash)).toEqual([
      share.contentHash,
    ]);
  });
});
