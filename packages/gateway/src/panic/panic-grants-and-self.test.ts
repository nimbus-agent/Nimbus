import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { memVault } from "../../test/fixtures/data-test-helpers.ts";
import {
  FEDERATION_IDENTITY_VAULT_KEY,
  loadOrCreateFederationIdentity,
} from "../federation/federation-identity.ts";
import { NamespaceStore } from "../federation/namespace-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { panicRpcDepsFrom } from "../ipc/panic-rpc.ts";
import { type LocalBaseline, PolicyGate } from "../policy/policy-gate.ts";
import { PolicyStore } from "../policy/policy-store.ts";
import { TeamVaultStore } from "../teamvault/team-vault-store.ts";
import { peerFingerprint } from "./panic-inventory.ts";
import { PanicLatch } from "./panic-latch.ts";

/**
 * Team-vault grants are federated grants: the `federation_grants` step revokes them with the
 * namespace grants, and the panic card counts them the same way, so plan and run agree. The card
 * also carries THIS machine's identity fingerprint, read without creating an identity.
 */

const BASELINE: LocalBaseline = {
  retentionDays: 7,
  hitlRequired: new Set(),
  quorum: new Map(),
  capabilitiesDisabled: new Set(),
};

function deps() {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const vault = memVault();
  const store = new PolicyStore(db);
  const d = panicRpcDepsFrom({
    vault,
    localIndex: new LocalIndex(db),
    panicLatch: new PanicLatch(),
    panicPolicy: { store, gate: new PolicyGate(store, BASELINE) },
  });
  if (d === undefined) throw new Error("deps expected");
  return { db, vault, d };
}

describe("panic: team-vault grants in federation_grants", () => {
  test("plan counts them and names their peers; the run revokes them with the same count", async () => {
    const f = deps();
    const ns = new NamespaceStore(f.db);
    ns.publish("eng", []);
    ns.grant("eng", "peer:a", "viewer", false);
    const tv = new TeamVaultStore(f.db);
    tv.createEntry("ops-bot", "slack", "owner");
    tv.grant("ops-bot", "peer:v", "slack.post");
    tv.grant("ops-bot", "peer:v", "slack.read");

    const plan = await f.d.plan();
    expect(plan.counts.federation_grants).toBe(3);
    expect(plan.peers.map((p) => p.peerId)).toEqual(["peer:a", "peer:v"]);

    const run = await f.d.run();
    const step = run.steps.find((s) => s.step === "federation_grants");
    expect(step).toEqual({ step: "federation_grants", outcome: "done", count: 3 });
    expect(run.counts).toEqual(plan.counts);
    expect(tv.checkGrant("ops-bot", "peer:v", "slack.post")).toBe(false);
    expect(tv.activeGrantSummary().count).toBe(0);
    expect(run.restore.some((l) => l.includes("nimbus team vault grant"))).toBe(true);
  });

  test("team-vault grants alone are not nothing_to_do", async () => {
    const f = deps();
    const tv = new TeamVaultStore(f.db);
    tv.createEntry("e", "github", "owner");
    tv.grant("e", "peer:v", "github.read");
    const run = await f.d.run();
    expect(run.steps.find((s) => s.step === "federation_grants")?.outcome).toBe("done");
  });
});

describe("panic card: this machine's identity fingerprint", () => {
  test("is the peerFingerprint of the stored identity public key", async () => {
    const f = deps();
    const kp = await loadOrCreateFederationIdentity(f.vault);
    const plan = await f.d.plan();
    expect(plan.selfFingerprint).toBe(peerFingerprint(kp.publicKey));
    expect(JSON.stringify(plan)).not.toContain(Buffer.from(kp.secretKey).toString("base64"));
  });

  test("is null with no identity, and reading it creates none", async () => {
    const f = deps();
    expect((await f.d.plan()).selfFingerprint).toBeNull();
    expect(await f.vault.get(FEDERATION_IDENTITY_VAULT_KEY)).toBeNull();
  });
});
