import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { memVault } from "../../test/fixtures/data-test-helpers.ts";
import { DelegationStore } from "../engine/delegation-store.ts";
import { NamespaceStore } from "../federation/namespace-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { peerFingerprint } from "../panic/panic-inventory.ts";
import { PanicLatch } from "../panic/panic-latch.ts";
import { type LocalBaseline, PolicyGate } from "../policy/policy-gate.ts";
import { PolicyStore } from "../policy/policy-store.ts";
import { TeamVaultStore } from "../teamvault/team-vault-store.ts";
import { ConsentCoordinatorImpl } from "./consent.ts";
import { createStreamRegistry } from "./engine-ask-stream.ts";
import { checkLanMethodAllowed, LanError } from "./lan-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { phase4RpcSkipped, type ServerCtx } from "./server/context.ts";
import { demoRefusal } from "./server/demo-gate.ts";
import { tryDispatchPhase4Rpc } from "./server/dispatchers.ts";
import { RpcMethodError } from "./server/rpc-error.ts";
import { type RevokePeerDeps, type RevokePeerResult, revokePeer } from "./team-revoke-peer-rpc.ts";

/**
 * `team.revokePeer` (`nimbus team revoke-peer`, the peer side of `nimbus panic`): ROUTED through the
 * real phase-4 chain, owner write kinds only (I63), refused on LAN by the `team` namespace entry,
 * audited, and addressed by the same fingerprint the panic card prints.
 */

const BASELINE: LocalBaseline = {
  retentionDays: 7,
  hitlRequired: new Set(),
  quorum: new Map(),
  capabilitiesDisabled: new Set(),
};

const KEY_A = new Uint8Array(32).fill(3);
const KEY_B = new Uint8Array(32).fill(4);
const KEY_C = new Uint8Array(32).fill(5);

const openDbs: Database[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

function fixture(kind: ClientKind = "cli") {
  const db = new Database(":memory:");
  openDbs.push(db);
  LocalIndex.ensureSchema(db);
  const localIndex = new LocalIndex(db);
  const store = new PolicyStore(db);
  const ctx: ServerCtx = {
    options: {
      listenPath: "",
      vault: memVault(),
      version: "test",
      localIndex,
      panicLatch: new PanicLatch(),
      panicPolicy: { store, gate: new PolicyGate(store, BASELINE) },
    },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: () => undefined,
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: () => kind,
  };
  const grants = new NamespaceStore(db);
  grants.publish("eng", []);
  grants.publish("ops", []);
  // peer:a — paired + two grants; peer:b and peer:c share a display name; peer:z has a grant only.
  localIndex.addLanPeer({
    peerId: "peer:a",
    peerPubkey: KEY_A,
    direction: "inbound",
    displayName: "laptop",
  });
  localIndex.addLanPeer({
    peerId: "peer:b",
    peerPubkey: KEY_B,
    direction: "inbound",
    displayName: "twin",
  });
  localIndex.addLanPeer({
    peerId: "peer:c",
    peerPubkey: KEY_C,
    direction: "outbound",
    displayName: "twin",
  });
  grants.grant("eng", "peer:a", "viewer", false);
  grants.grant("ops", "peer:a", "viewer", false);
  grants.grant("eng", "peer:b", "viewer", false);
  grants.grant("eng", "peer:z", "viewer", false);
  const teamVault = new TeamVaultStore(db);
  teamVault.createEntry("ops-bot", "slack", "owner");
  teamVault.grant("ops-bot", "peer:a", "slack.post");
  teamVault.grant("ops-bot", "peer:b", "slack.post");
  teamVault.grant("ops-bot", "peer:v", "slack.read");
  const delegations = new DelegationStore(db);
  for (const peer of ["peer:a", "peer:a", "peer:b"]) {
    delegations.create({
      delegatePeer: peer,
      scopeKind: "service",
      scopeValue: "github",
      expiresAt: Date.now() + 60_000,
    });
  }
  const call = (params: unknown) => tryDispatchPhase4Rpc(ctx, "team.revokePeer", params, "c1");
  return { db, ctx, localIndex, grants, teamVault, delegations, store, call };
}

const peerIds = (f: ReturnType<typeof fixture>) =>
  f.localIndex.listLanPeers().map((r) => r.peer_id);
const auditRows = (f: ReturnType<typeof fixture>) =>
  f.db
    .query<{ action_json: string }, []>(
      `SELECT action_json FROM audit_log WHERE action_type = 'team.revokePeer'`,
    )
    .all();

const errOf = (p: Promise<unknown>) => p.then(() => undefined).catch((e: unknown) => e);

describe("team.revokePeer", () => {
  test("by fingerprint: revokes every grant of the peer, removes its pairing, audits once", async () => {
    const f = fixture();
    const r = (await f.call({ peer: peerFingerprint(KEY_A) })) as RevokePeerResult;
    expect(r).toEqual({
      peerId: "peer:a",
      name: "laptop",
      grantsRevoked: 2,
      teamVaultGrantsRevoked: 1,
      delegationsRevoked: 2,
      pairingRemoved: true,
      policyAnchorPinned: false,
    });
    expect(peerIds(f)).toEqual(["peer:b", "peer:c"]);
    expect(f.grants.activeGrantSummary().peers).toEqual(["peer:b", "peer:z"]);
    // The other peers' team-vault grants and delegations are untouched (negative control).
    expect(f.teamVault.activeGrantSummary().peers).toEqual(["peer:b", "peer:v"]);
    expect(f.teamVault.checkGrant("ops-bot", "peer:a", "slack.post")).toBe(false);
    expect(f.delegations.listActive(Date.now()).map((d) => d.delegatePeer)).toEqual(["peer:b"]);
    const rows = auditRows(f);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.action_json ?? "{}")).toEqual({
      peerId: "peer:a",
      grantsRevoked: 2,
      teamVaultGrantsRevoked: 1,
      delegationsRevoked: 2,
      pairingRemoved: true,
    });
  });

  test("a fingerprint matches case-insensitively and with surrounding space", async () => {
    const f = fixture();
    const r = (await f.call({
      peer: ` ${peerFingerprint(KEY_A).toUpperCase()} `,
    })) as RevokePeerResult;
    expect(r.peerId).toBe("peer:a");
  });

  test("by a name that matches exactly one peer", async () => {
    const f = fixture();
    const r = (await f.call({ peer: "laptop" })) as RevokePeerResult;
    expect(r.peerId).toBe("peer:a");
  });

  test("a grant-only peer (no pairing left) is addressed by its name and keeps no pairing", async () => {
    const f = fixture();
    const r = (await f.call({ peer: "peer:z" })) as RevokePeerResult;
    expect(r).toMatchObject({ peerId: "peer:z", grantsRevoked: 1, pairingRemoved: false });
    expect(peerIds(f)).toEqual(["peer:a", "peer:b", "peer:c"]);
  });

  test("a peer holding only a team-vault grant is a candidate too", async () => {
    const f = fixture();
    const r = (await f.call({ peer: "peer:v" })) as RevokePeerResult;
    expect(r).toMatchObject({ peerId: "peer:v", teamVaultGrantsRevoked: 1, pairingRemoved: false });
  });

  test("a name match is exact and case-sensitive", async () => {
    const f = fixture();
    const err = (await errOf(f.call({ peer: "Laptop" }))) as Error;
    expect(err.message).toStartWith("unknown_peer: ");
  });

  test("an ambiguous name is refused, naming each match's fingerprint; nothing changes", async () => {
    const f = fixture();
    const err = (await errOf(f.call({ peer: "twin" }))) as Error;
    expect(err.message).toStartWith("ambiguous_peer: ");
    expect(err.message).toContain(peerFingerprint(KEY_B));
    expect(err.message).toContain(peerFingerprint(KEY_C));
    expect(peerIds(f)).toEqual(["peer:a", "peer:b", "peer:c"]);
    expect(f.grants.activeGrantSummary().count).toBe(4);
    expect(f.teamVault.activeGrantSummary().count).toBe(3);
    expect(auditRows(f)).toHaveLength(0);
  });

  test("an unknown peer is refused; nothing changes", async () => {
    const f = fixture();
    const err = (await errOf(f.call({ peer: "nobody" }))) as Error;
    expect(err.message).toStartWith("unknown_peer: ");
    expect(peerIds(f)).toHaveLength(3);
    expect(auditRows(f)).toHaveLength(0);
  });

  test("bad params are -32602", async () => {
    const f = fixture();
    for (const p of [{}, { peer: "" }, { peer: "  " }, { peer: 1 }, { peer: "a", x: 1 }, null]) {
      const err = (await errOf(f.call(p))) as { rpcCode?: number };
      expect(err.rpcCode).toBe(-32602);
    }
  });

  test("policyAnchorPinned reports this machine's anchor pin", async () => {
    const f = fixture();
    f.store.pinAnchorPubkey("AAAA", "manual", Date.now());
    const r = (await f.call({ peer: "laptop" })) as RevokePeerResult;
    expect(r.policyAnchorPinned).toBe(true);
  });

  test("refused to editor and the non-owner kinds before anything changes; served to ui", async () => {
    for (const kind of ["editor", "mcp", "http", "chatops", "unknown"] as const) {
      const f = fixture(kind);
      const err = (await errOf(f.call({ peer: "laptop" }))) as Error;
      expect(err.message).toMatch(/^ERR_TEAM_REVOKE_FORBIDDEN_CLIENT: /);
      expect(peerIds(f)).toHaveLength(3);
      expect(auditRows(f)).toHaveLength(0);
    }
    const ui = fixture("ui");
    expect(((await ui.call({ peer: "laptop" })) as RevokePeerResult).peerId).toBe("peer:a");
  });

  test("a gateway with no index answers ERR_TEAM_REVOKE_UNAVAILABLE (kind checked first)", async () => {
    const f = fixture();
    const { localIndex: _dropped, ...noIndex } = f.ctx.options;
    const ctx: ServerCtx = { ...f.ctx, options: noIndex };
    await expect(tryDispatchPhase4Rpc(ctx, "team.revokePeer", { peer: "x" }, "c1")).rejects.toThrow(
      /ERR_TEAM_REVOKE_UNAVAILABLE/,
    );
    const editor: ServerCtx = { ...ctx, getClientKind: () => "editor" };
    await expect(
      tryDispatchPhase4Rpc(editor, "team.revokePeer", { peer: "x" }, "c1"),
    ).rejects.toThrow(/ERR_TEAM_REVOKE_FORBIDDEN_CLIENT/);
  });

  test("other team.* methods are not claimed by this dispatcher", async () => {
    const f = fixture();
    expect(await tryDispatchPhase4Rpc(f.ctx, "team.other", {}, "c1")).toBe(phase4RpcSkipped);
  });

  test("one transaction: a later write that throws rolls back the earlier ones; no audit row", () => {
    const f = fixture();
    const deps: RevokePeerDeps = {
      db: f.db,
      lanPeers: {
        listLanPeers: () => f.localIndex.listLanPeers(),
        removeLanPeer: () => {
          throw new Error("disk full");
        },
      },
      grants: f.grants,
      teamVaultGrants: f.teamVault,
      delegations: f.delegations,
      policy: f.store,
      now: () => 1_000,
    };
    expect(() => revokePeer(deps, "laptop")).toThrow("disk full");
    expect(f.grants.activeGrantSummary().count).toBe(4);
    expect(f.teamVault.activeGrantSummary().count).toBe(3);
    expect(f.delegations.listActive(Date.now())).toHaveLength(3);
    expect(peerIds(f)).toEqual(["peer:a", "peer:b", "peer:c"]);
    expect(auditRows(f)).toHaveLength(0);
  });

  test("refused on a demo gateway (I41); a sibling team read is not", () => {
    expect(demoRefusal("team.revokePeer")).toBeInstanceOf(RpcMethodError);
    expect(demoRefusal("team.auditMerged")).toBeUndefined();
  });

  test("LAN: refused by the team namespace entry", () => {
    const peer = { peerId: "p", writeAllowed: true };
    expect(() => checkLanMethodAllowed("team.revokePeer", peer)).toThrow(LanError);
    expect(() => checkLanMethodAllowed("team.revokePeer", peer)).toThrow(/not callable over LAN/);
    expect(() => checkLanMethodAllowed("agents.ownership", peer)).not.toThrow();
  });
});
