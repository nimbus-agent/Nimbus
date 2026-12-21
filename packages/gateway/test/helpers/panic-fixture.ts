// Shared fixture for the panic run and step tests: real stores on an in-memory index, an
// in-memory Vault, fake LAN/ChatOps services and the inventory over the same state.
import { Database } from "bun:sqlite";
import { ensureChannelSalt } from "../../src/chatops/channel-salt.ts";
import { addApiToken } from "../../src/clips/clip-token-store.ts";
import { DelegationStore } from "../../src/engine/delegation-store.ts";
import { loadOrCreateFederationIdentity } from "../../src/federation/federation-identity.ts";
import { NamespaceStore } from "../../src/federation/namespace-store.ts";
import { LocalIndex } from "../../src/index/local-index.ts";
import { buildPanicInventory } from "../../src/panic/panic-inventory.ts";
import { PanicLatch } from "../../src/panic/panic-latch.ts";
import { panicAuditFor } from "../../src/panic/panic-run.ts";
import type { PanicService, PanicStepsDeps } from "../../src/panic/panic-steps.ts";
import { type LocalBaseline, PolicyGate } from "../../src/policy/policy-gate.ts";
import { PolicyStore } from "../../src/policy/policy-store.ts";
import { ensureShareKeypair } from "../../src/share/share-keypair.ts";
import { TeamVaultStore } from "../../src/teamvault/team-vault-store.ts";
import { ensureToolgenKeypair } from "../../src/toolgen/toolgen-keypair.ts";
import type { NimbusVault } from "../../src/vault/nimbus-vault.ts";
import { memVault } from "../fixtures/data-test-helpers.ts";

export const SECRET = "s3cr3t-panic-run-sentinel-0xFEEDFACE";
export const BASELINE: LocalBaseline = {
  retentionDays: 7,
  hitlRequired: new Set(),
  quorum: new Map(),
  capabilitiesDisabled: new Set(),
};

export type FakeService = { running: boolean; stops: number; fail: boolean; svc: PanicService };

export function fakeService(running: boolean): FakeService {
  const s: FakeService = {
    running,
    stops: 0,
    fail: false,
    svc: {
      running: () => s.running,
      stop: async () => {
        s.stops++;
        if (s.fail) throw new Error("stop refused");
        s.running = false;
      },
    },
  };
  return s;
}

export function fixture(vault: NimbusVault = memVault()) {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const index = new LocalIndex(db);
  const delegations = new DelegationStore(db);
  const grants = new NamespaceStore(db);
  const teamVaultGrants = new TeamVaultStore(db);
  const store = new PolicyStore(db);
  const gate = new PolicyGate(store, BASELINE);
  const latch = new PanicLatch();
  const lan = fakeService(false);
  const chatops = fakeService(false);
  let discoveryStops = 0;
  const deps: PanicStepsDeps = {
    vault,
    latch,
    lan: lan.svc,
    chatops: chatops.svc,
    discovery: {
      stop: () => {
        discoveryStops++;
      },
    },
    delegations,
    grants,
    teamVaultGrants,
    lanPeers: index,
    policy: { store, gate },
    now: () => 1_000,
  };
  const inventory = () =>
    buildPanicInventory({
      vault,
      lanListening: () => lan.running,
      chatopsRunning: () => chatops.running,
      delegations,
      grants,
      teamVaultGrants,
      lanPeers: index,
      policy: store,
    });
  const audit = panicAuditFor(db);
  const rows = () =>
    db
      .query<{ action_type: string; action_json: string }, []>(
        `SELECT action_type, action_json FROM audit_log WHERE action_type LIKE 'panic.%' ORDER BY id`,
      )
      .all();
  return {
    vault,
    db,
    index,
    delegations,
    grants,
    store,
    latch,
    lan,
    chatops,
    deps,
    inventory,
    audit,
    rows,
    discoveryStops: () => discoveryStops,
  };
}

export type Fixture = ReturnType<typeof fixture>;

export async function seed(f: Fixture): Promise<void> {
  f.lan.running = true;
  f.chatops.running = true;
  await f.vault.set("http_api.deployment_token", SECRET);
  await f.vault.set("identity.scim.bearer", `${SECRET}-scim`);
  await addApiToken(f.vault, "clipper", `${SECRET}-clip`, ["clip"]);
  await addApiToken(f.vault, "agent", `${SECRET}-agent`, ["clip"]);
  await f.vault.set("github.pat", `${SECRET}-gh`);
  await ensureChannelSalt(f.vault);
  await loadOrCreateFederationIdentity(f.vault);
  await ensureShareKeypair(f.vault);
  await ensureToolgenKeypair(f.vault);
  f.delegations.create({
    delegatePeer: "peer:a",
    scopeKind: "service",
    scopeValue: "github",
    expiresAt: Date.now() + 60_000,
  });
  f.grants.publish("eng", []);
  f.grants.grant("eng", "peer:a", "viewer", false);
  // A grant whose peer is no longer paired (Review Focus 5).
  f.grants.grant("eng", "peer:gone", "viewer", false);
  f.index.addLanPeer({
    peerId: "peer:a",
    peerPubkey: new Uint8Array(32).fill(3),
    direction: "inbound",
  });
}
