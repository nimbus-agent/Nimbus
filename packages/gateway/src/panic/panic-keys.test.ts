import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { memVault } from "../../test/fixtures/data-test-helpers.ts";
import { CHATOPS_CHANNEL_SALT, ensureChannelSalt } from "../chatops/channel-salt.ts";
import {
  FEDERATION_IDENTITY_VAULT_KEY,
  loadOrCreateFederationIdentity,
} from "../federation/federation-identity.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { ensureAnchorKeypair, POLICY_SIGNING_PUBKEY } from "../policy/anchor-keypair.ts";
import { type LocalBaseline, PolicyGate } from "../policy/policy-gate.ts";
import { PolicyStore } from "../policy/policy-store.ts";
import { ensureShareKeypair, SHARE_SIGNING_PUBKEY } from "../share/share-keypair.ts";
import { artifactDigest, canonicalArtifactBytes } from "../toolgen/toolgen-artifact.ts";
import { reconcileSavedTools } from "../toolgen/toolgen-boot-reconcile.ts";
import {
  signArtifact,
  TOOLGEN_SIGNING_PRIVKEY,
  TOOLGEN_SIGNING_PUBKEY,
} from "../toolgen/toolgen-keypair.ts";
import {
  getSavedTool,
  insertSavedTool,
  repairDisabledSavedTool,
} from "../toolgen/toolgen-saved-repo.ts";
import { writeSavedTool } from "../toolgen/toolgen-saved-store.ts";
import { emitToolScript } from "../toolgen/toolgen-stub.ts";
import type { GeneratedToolArtifact } from "../toolgen/toolgen-types.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { rotateChatopsSalt, rotateIdentityKey, rotateSigningKeys } from "./panic-keys.ts";
import { PANIC_STEP_ORDER } from "./panic-types.ts";

const BASELINE: LocalBaseline = {
  retentionDays: 7,
  hitlRequired: new Set(),
  quorum: new Map(),
  capabilitiesDisabled: new Set(),
};

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempConfigDir(): string {
  const d = mkdtempSync(join(tmpdir(), "nimbus-panic-keys-"));
  tempDirs.push(d);
  return d;
}

function migratedDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

function policyDeps(db: Database) {
  const store = new PolicyStore(db);
  return { store, gate: new PolicyGate(store, BASELINE), nowMs: 10 };
}

const ART: GeneratedToolArtifact = {
  toolId: "t1",
  toolName: "generated_t1",
  description: "list open PRs",
  body: "export async function run() { return 1; }",
  approvedHosts: ["api.example.com"],
  credentialHosts: [],
  manifest: {
    id: "toolgen.t1",
    version: "0.0.0",
    permissions: { network: [], filesystem: { read: [], write: [] } },
    updateChannel: "stable",
  },
  inputSchema: { type: "object", properties: {} },
};

/** Sign, write and row a saved tool the way the save gate does (sign, files, then the row). */
async function saveTool(db: Database, configDir: string, vault: NimbusVault): Promise<void> {
  const canonicalJson = canonicalArtifactBytes(ART);
  const { sigB64, pubkeyB64 } = await signArtifact(vault, canonicalJson);
  await writeSavedTool(configDir, ART.toolId, {
    canonicalJson,
    sigB64,
    script: emitToolScript(ART),
  });
  if (getSavedTool(db, ART.toolId) === null) {
    insertSavedTool(db, {
      toolId: ART.toolId,
      toolName: ART.toolName,
      description: ART.description,
      artifactJson: canonicalJson,
      artifactDigest: artifactDigest(ART),
      signature: sigB64,
      pubkey: pubkeyB64,
      approvedAt: 1,
      savedAt: 1,
      lastLoadedAt: null,
      disabledReason: null,
    });
  } else {
    repairDisabledSavedTool(db, ART.toolId, { signature: sigB64, pubkey: pubkeyB64, savedAt: 2 });
  }
}

function reconcile(db: Database, configDir: string, vault: NimbusVault) {
  return reconcileSavedTools({
    db,
    configDir,
    vault,
    logger: { warn: () => undefined, info: () => undefined },
    config: { enabled: true },
    enforced: { capabilitiesDisabled: new Set<string>() },
  });
}

describe("panic-types", () => {
  test("PANIC_STEP_ORDER is listeners, bearers, stores, then keys", () => {
    expect(PANIC_STEP_ORDER).toEqual([
      "lan_stop",
      "chatops_stop",
      "http_bearers",
      "delegations",
      "federation_grants",
      "lan_pairings",
      "identity_key",
      "signing_keys",
    ]);
  });
});

describe("rotateIdentityKey", () => {
  test("the identity secret differs after rotation", async () => {
    const vault = memVault();
    const old = await loadOrCreateFederationIdentity(vault);
    const oldStored = await vault.get(FEDERATION_IDENTITY_VAULT_KEY);
    const r = await rotateIdentityKey(vault);
    expect(r).toEqual({ outcome: "done", count: 1 });
    const stored = await vault.get(FEDERATION_IDENTITY_VAULT_KEY);
    expect(stored).not.toBe(oldStored);
    const next = await loadOrCreateFederationIdentity(vault);
    expect(Buffer.from(next.publicKey).toString("hex")).not.toBe(
      Buffer.from(old.publicKey).toString("hex"),
    );
  });

  test("a failing Vault write is reported failed, never thrown", async () => {
    const vault = memVault();
    vault.set = () => Promise.reject(new Error("vault locked"));
    const r = await rotateIdentityKey(vault);
    expect(r.outcome).toBe("failed");
    expect(r.count).toBe(0);
    expect(r.error).toContain("vault locked");
  });
});

describe("rotateChatopsSalt", () => {
  test("the salt differs after rotation", async () => {
    const vault = memVault();
    const old = await ensureChannelSalt(vault);
    const r = await rotateChatopsSalt(vault);
    expect(r).toEqual({ outcome: "done", count: 1 });
    expect(await vault.get(CHATOPS_CHANNEL_SALT)).not.toBe(old);
    expect(JSON.stringify(r)).not.toContain(old);
  });

  test("no salt before is nothing_to_do", async () => {
    const r = await rotateChatopsSalt(memVault());
    expect(r).toEqual({ outcome: "nothing_to_do", count: 0 });
  });
});

describe("rotateSigningKeys", () => {
  test("rotates share and toolgen; no anchor keypair → the anchor part does nothing", async () => {
    const vault = memVault();
    const share = await ensureShareKeypair(vault);
    const db = migratedDb();
    const r = await rotateSigningKeys(vault, policyDeps(db));
    // Toolgen had no pair: a key is written, but nothing was rotated.
    expect(r).toEqual({
      outcome: "done",
      count: 1,
      anchorReported: false,
      shareOldFingerprint: publisherKeyFingerprint(share.pubkeyB64),
    });
    expect(await vault.get(SHARE_SIGNING_PUBKEY)).not.toBe(share.pubkeyB64);
    expect(await vault.get(POLICY_SIGNING_PUBKEY)).toBeNull();
  });

  test("a saved generated tool signed before rotation is refused (pubkey_rotated) until re-signed", async () => {
    const vault = memVault();
    const db = migratedDb();
    const configDir = tempConfigDir();
    await saveTool(db, configDir, vault);
    expect((await reconcile(db, configDir, vault)).verified).toBe(1);
    const oldToolgenPub = await vault.get(TOOLGEN_SIGNING_PUBKEY);

    const r = await rotateSigningKeys(vault, policyDeps(db));
    expect(r.outcome).toBe("done");
    expect(await vault.get(TOOLGEN_SIGNING_PUBKEY)).not.toBe(oldToolgenPub);

    expect((await reconcile(db, configDir, vault)).disabled).toBe(1);
    expect(getSavedTool(db, ART.toolId)?.disabledReason).toBe("pubkey_rotated");

    // Re-approval re-signs with the new key; the tool verifies again.
    await saveTool(db, configDir, vault);
    expect((await reconcile(db, configDir, vault)).verified).toBe(1);
    expect(getSavedTool(db, ART.toolId)?.disabledReason).toBeNull();
  });

  test("a failed toolgen seed write leaves no key that verifies a tool signed with the old seed", async () => {
    const vault = memVault();
    const db = migratedDb();
    const configDir = tempConfigDir();
    await saveTool(db, configDir, vault);
    const set = vault.set;
    vault.set = (k, v) =>
      k === TOOLGEN_SIGNING_PRIVKEY ? Promise.reject(new Error("keychain refused")) : set(k, v);

    const r = await rotateSigningKeys(vault, policyDeps(db));
    expect(r.outcome).toBe("failed");
    expect(r.error).toContain("keychain refused");

    vault.set = set;
    expect((await reconcile(db, configDir, vault)).verified).toBe(0);
    expect(getSavedTool(db, ART.toolId)?.disabledReason).not.toBeNull();
  });

  test("counts all three pairs when this machine governs itself as an anchor", async () => {
    const vault = memVault();
    await ensureShareKeypair(vault);
    await signArtifact(vault, "x");
    const anchor = await ensureAnchorKeypair(vault);
    const deps = policyDeps(migratedDb());
    deps.store.pinAnchorPubkey(anchor.pubkeyB64, "manual", 1);
    const r = await rotateSigningKeys(vault, deps);
    expect(r.outcome).toBe("done");
    expect(r.count).toBe(3);
    expect(r.anchorReported).toBe(true);
    expect(await vault.get(POLICY_SIGNING_PUBKEY)).not.toBe(anchor.pubkeyB64);
  });

  test("a throwing toolgen rotation still rotates share and anchor, and reports failed", async () => {
    const vault = memVault();
    const share = await ensureShareKeypair(vault);
    const anchor = await ensureAnchorKeypair(vault);
    const deps = policyDeps(migratedDb());
    deps.store.pinAnchorPubkey(anchor.pubkeyB64, "manual", 1);
    const r = await rotateSigningKeys(vault, {
      ...deps,
      rotate: {
        toolgen: () => Promise.reject(new Error("toolgen keychain refused")),
      },
    });
    expect(r.outcome).toBe("failed");
    expect(r.error).toContain("toolgen keychain refused");
    expect(r.count).toBe(2);
    expect(r.shareOldFingerprint).toBe(publisherKeyFingerprint(share.pubkeyB64));
    expect(await vault.get(SHARE_SIGNING_PUBKEY)).not.toBe(share.pubkeyB64);
    expect(await vault.get(POLICY_SIGNING_PUBKEY)).not.toBe(anchor.pubkeyB64);
  });

  test("a failed anchor rotation is reported failed with its error; the others still rotate", async () => {
    const vault = memVault();
    const share = await ensureShareKeypair(vault);
    const r = await rotateSigningKeys(vault, {
      ...policyDeps(migratedDb()),
      rotate: {
        anchor: () => Promise.resolve({ outcome: "failed", error: "could not re-sign" }),
      },
    });
    expect(r.outcome).toBe("failed");
    expect(r.error).toContain("could not re-sign");
    expect(r.count).toBe(1);
    expect(r.shareOldFingerprint).toBe(publisherKeyFingerprint(share.pubkeyB64));
  });

  test("a failed share rotation leaves no fingerprint", async () => {
    const vault = memVault();
    const r = await rotateSigningKeys(vault, {
      ...policyDeps(migratedDb()),
      rotate: { share: () => Promise.reject(new Error("share write failed")) },
    });
    expect(r.outcome).toBe("failed");
    expect(r.error).toContain("share write failed");
    expect(r.shareOldFingerprint).toBeUndefined();
  });
});
