import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import nacl from "tweetnacl";
import { memVault } from "../../test/fixtures/data-test-helpers.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { decodeBase64, encodeBase64 } from "../util/base64.ts";
import { generateEd25519Keypair } from "../util/ed25519.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  ensureAnchorKeypair,
  POLICY_SIGNING_PRIVKEY,
  POLICY_SIGNING_PUBKEY,
  rotateAnchorKeypair,
} from "./anchor-keypair.ts";
import { authorPolicy } from "./policy-author.ts";
import { type LocalBaseline, PolicyGate, verifyCandidate } from "./policy-gate.ts";
import { PolicyStore } from "./policy-store.ts";

/**
 * Minimal in-memory NimbusVault. `ensureAnchorKeypair` only calls `get`/`set`;
 * `delete`/`listKeys` are stubbed to satisfy the interface and assert they are never used.
 */
class FakeVault implements NimbusVault {
  readonly store = new Map<string, string>();

  get(key: string): Promise<string | null> {
    return Promise.resolve(this.store.get(key) ?? null);
  }

  set(key: string, value: string): Promise<void> {
    this.store.set(key, value);
    return Promise.resolve();
  }

  delete(_key: string): Promise<void> {
    throw new Error("delete must not be called by ensureAnchorKeypair");
  }

  listKeys(_prefix?: string): Promise<string[]> {
    throw new Error("listKeys must not be called by ensureAnchorKeypair");
  }
}

describe("ensureAnchorKeypair", () => {
  let vault: FakeVault;

  beforeEach(() => {
    vault = new FakeVault();
  });

  it("generates and persists a fresh 32-byte keypair on first call (empty vault)", async () => {
    const { privkeyB64, pubkeyB64 } = await ensureAnchorKeypair(vault);

    // Both keys were persisted under the canonical vault keys.
    expect(vault.store.get(POLICY_SIGNING_PRIVKEY)).toBe(privkeyB64);
    expect(vault.store.get(POLICY_SIGNING_PUBKEY)).toBe(pubkeyB64);

    // Returned base64 values decode to exactly 32 bytes each (Ed25519 seed/pubkey).
    expect(decodeBase64(privkeyB64)).toHaveLength(32);
    expect(decodeBase64(pubkeyB64)).toHaveLength(32);
  });

  it("returns the same persisted values on a second call (no regeneration)", async () => {
    const first = await ensureAnchorKeypair(vault);
    const second = await ensureAnchorKeypair(vault);

    expect(second.privkeyB64).toBe(first.privkeyB64);
    expect(second.pubkeyB64).toBe(first.pubkeyB64);

    // Stored values are unchanged across the two calls.
    expect(vault.store.get(POLICY_SIGNING_PRIVKEY)).toBe(first.privkeyB64);
    expect(vault.store.get(POLICY_SIGNING_PUBKEY)).toBe(first.pubkeyB64);
  });

  it("regenerates a valid 32-byte pair when a persisted privkey is the wrong length", async () => {
    const badPriv = encodeBase64(new Uint8Array(10));
    const goodPub = encodeBase64(new Uint8Array(32).fill(7));
    await vault.set(POLICY_SIGNING_PRIVKEY, badPriv);
    await vault.set(POLICY_SIGNING_PUBKEY, goodPub);

    const { privkeyB64, pubkeyB64 } = await ensureAnchorKeypair(vault);

    expect(privkeyB64).not.toBe(badPriv);
    expect(decodeBase64(privkeyB64)).toHaveLength(32);
    expect(decodeBase64(pubkeyB64)).toHaveLength(32);
    expect(vault.store.get(POLICY_SIGNING_PRIVKEY)).toBe(privkeyB64);
    expect(vault.store.get(POLICY_SIGNING_PUBKEY)).toBe(pubkeyB64);
  });

  it("regenerates when a persisted pubkey is the wrong length (priv valid)", async () => {
    const goodPriv = encodeBase64(new Uint8Array(32).fill(3));
    const badPub = encodeBase64(new Uint8Array(5));
    await vault.set(POLICY_SIGNING_PRIVKEY, goodPriv);
    await vault.set(POLICY_SIGNING_PUBKEY, badPub);

    const { privkeyB64, pubkeyB64 } = await ensureAnchorKeypair(vault);

    expect(pubkeyB64).not.toBe(badPub);
    expect(decodeBase64(privkeyB64)).toHaveLength(32);
    expect(decodeBase64(pubkeyB64)).toHaveLength(32);
  });

  it("regenerates when a persisted value is not valid base64", async () => {
    await vault.set(POLICY_SIGNING_PRIVKEY, "!!! not base64 !!!");
    await vault.set(POLICY_SIGNING_PUBKEY, encodeBase64(new Uint8Array(32)));

    const { privkeyB64, pubkeyB64 } = await ensureAnchorKeypair(vault);

    expect(decodeBase64(privkeyB64)).toHaveLength(32);
    expect(decodeBase64(pubkeyB64)).toHaveLength(32);
    expect(vault.store.get(POLICY_SIGNING_PRIVKEY)).toBe(privkeyB64);
  });
});

describe("ensureAnchorKeypair derivation check", () => {
  it("regenerates a stored pair whose pubkey does not derive from the privkey", async () => {
    const vault = new FakeVault();
    const a = generateEd25519Keypair();
    const b = generateEd25519Keypair();
    const privA = encodeBase64(a.privkey);
    const pubB = encodeBase64(b.pubkey);
    await vault.set(POLICY_SIGNING_PRIVKEY, privA);
    await vault.set(POLICY_SIGNING_PUBKEY, pubB);

    const { privkeyB64, pubkeyB64 } = await ensureAnchorKeypair(vault);

    // Not the mismatched pair: a fresh pair whose pubkey derives from its privkey.
    expect(privkeyB64 === privA && pubkeyB64 === pubB).toBe(false);
    const derived = nacl.sign.keyPair.fromSeed(decodeBase64(privkeyB64)).publicKey;
    expect(encodeBase64(derived)).toBe(pubkeyB64);
    expect(vault.store.get(POLICY_SIGNING_PRIVKEY)).toBe(privkeyB64);
    expect(vault.store.get(POLICY_SIGNING_PUBKEY)).toBe(pubkeyB64);
  });

  it("keeps a stored pair whose pubkey derives from the privkey", async () => {
    const vault = new FakeVault();
    const kp = generateEd25519Keypair();
    await vault.set(POLICY_SIGNING_PRIVKEY, encodeBase64(kp.privkey));
    await vault.set(POLICY_SIGNING_PUBKEY, encodeBase64(kp.pubkey));
    const got = await ensureAnchorKeypair(vault);
    expect(got.privkeyB64).toBe(encodeBase64(kp.privkey));
    expect(got.pubkeyB64).toBe(encodeBase64(kp.pubkey));
  });
});

const TOML = `[policy]\nversion=2\norg="acme"\n[policy.retention]\nmin_days=30\n`;
const BASELINE: LocalBaseline = {
  retentionDays: 7,
  hitlRequired: new Set(),
  quorum: new Map(),
  capabilitiesDisabled: new Set(),
};

/** An anchor that signed TOML with its Vault pair and pinned itself, as `authorPolicy` leaves it. */
async function seededAnchor(opts: { withPolicy: boolean }) {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  const store = new PolicyStore(db);
  const gate = new PolicyGate(store, BASELINE);
  const vault = memVault();
  const { privkeyB64, pubkeyB64 } = await ensureAnchorKeypair(vault);
  if (opts.withPolicy) {
    const r = authorPolicy({ store, gate, db, privkeyB64, pubkeyB64, nowMs: 10 }, TOML);
    expect(r.ok).toBe(true);
  } else {
    store.pinAnchorPubkey(pubkeyB64, "manual", 10);
  }
  return { db, store, gate, vault, oldPriv: privkeyB64, oldPub: pubkeyB64 };
}

describe("rotateAnchorKeypair", () => {
  it("is nothing_to_do when the Vault holds no anchor keypair", async () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const store = new PolicyStore(db);
    const gate = new PolicyGate(store, BASELINE);
    const vault = memVault();
    const r = await rotateAnchorKeypair({ vault, store, gate, nowMs: 20 });
    expect(r.outcome).toBe("nothing_to_do");
    expect(await vault.get(POLICY_SIGNING_PRIVKEY)).toBeNull();
    expect(store.getAnchorPubkey()).toBeUndefined();
    db.close();
  });

  it("stores a new pair, re-pins to it, and the persisted policy re-verifies under the new pin", async () => {
    const { db, store, gate, vault, oldPriv, oldPub } = await seededAnchor({ withPolicy: true });
    const before = store.load();

    const r = await rotateAnchorKeypair({ vault, store, gate, nowMs: 20 });

    expect(r.outcome).toBe("done");
    const newPriv = await vault.get(POLICY_SIGNING_PRIVKEY);
    const newPub = await vault.get(POLICY_SIGNING_PUBKEY);
    expect(newPriv).not.toBe(oldPriv);
    expect(newPub).not.toBe(oldPub);
    expect(store.getAnchorPubkey()).toBe(newPub ?? "");
    const after = store.load();
    expect(after?.toml).toBe(before?.toml);
    expect(after?.org).toBe(before?.org);
    expect(after?.version).toBe(before?.version);
    expect(after?.sig).not.toBe(before?.sig);
    expect(verifyCandidate(after?.toml ?? "", after?.sig ?? "", newPub ?? "")).not.toBeNull();
    // The old key no longer verifies the persisted copy.
    expect(verifyCandidate(after?.toml ?? "", after?.sig ?? "", oldPub)).toBeNull();
    // A restart (new gate over the same DB) is still governed by the re-signed policy.
    const restarted = new PolicyGate(store, BASELINE);
    expect(restarted.status().signatureValid).toBe(true);
    expect(restarted.enforced().retentionDays).toBe(30);
    db.close();
  });

  it("with no persisted policy, rotates the pair and re-pins only", async () => {
    const { db, store, gate, vault, oldPub } = await seededAnchor({ withPolicy: false });
    const r = await rotateAnchorKeypair({ vault, store, gate, nowMs: 20 });
    expect(r.outcome).toBe("done");
    const newPub = await vault.get(POLICY_SIGNING_PUBKEY);
    expect(newPub).not.toBe(oldPub);
    expect(store.getAnchorPubkey()).toBe(newPub ?? "");
    expect(store.load()).toBeUndefined();
    db.close();
  });

  it("when resign returns null, the old pair and pin are unchanged and the outcome is failed", async () => {
    const { db, store, gate, vault, oldPriv, oldPub } = await seededAnchor({ withPolicy: true });
    const before = store.load();
    const r = await rotateAnchorKeypair({ vault, store, gate, nowMs: 20, resign: () => null });
    expect(r.outcome).toBe("failed");
    expect(typeof r.error).toBe("string");
    expect(await vault.get(POLICY_SIGNING_PRIVKEY)).toBe(oldPriv);
    expect(await vault.get(POLICY_SIGNING_PUBKEY)).toBe(oldPub);
    expect(store.getAnchorPubkey()).toBe(oldPub);
    expect(store.load()).toEqual(before);
    db.close();
  });

  it("a mismatch between the two key writes leaves the old pair, pin and persisted copy", async () => {
    const { db, store, gate, vault, oldPriv, oldPub } = await seededAnchor({ withPolicy: true });
    const before = store.load();
    // A Vault whose pubkey write lands a different key (a torn write): the read-back check fails.
    const torn: NimbusVault = {
      get: (k) => vault.get(k),
      set: (k, v) =>
        k === POLICY_SIGNING_PUBKEY && v !== oldPub
          ? vault.set(k, encodeBase64(generateEd25519Keypair().pubkey))
          : vault.set(k, v),
      delete: (k) => vault.delete(k),
      listKeys: (p) => vault.listKeys(p),
    };
    const r = await rotateAnchorKeypair({ vault: torn, store, gate, nowMs: 20 });
    expect(r.outcome).toBe("failed");
    expect(await vault.get(POLICY_SIGNING_PRIVKEY)).toBe(oldPriv);
    expect(await vault.get(POLICY_SIGNING_PUBKEY)).toBe(oldPub);
    expect(store.getAnchorPubkey()).toBe(oldPub);
    expect(store.load()).toEqual(before);
    db.close();
  });

  it("a frozen pin is left frozen: the pair rotates, the pin and persisted copy stay", async () => {
    const { db, store, gate, vault, oldPub } = await seededAnchor({ withPolicy: true });
    const before = store.load();
    expect(store.setFrozen(true)).toBe(true);
    const r = await rotateAnchorKeypair({ vault, store, gate, nowMs: 20 });
    expect(r.outcome).toBe("done");
    expect(await vault.get(POLICY_SIGNING_PUBKEY)).not.toBe(oldPub);
    expect(store.getAnchorPubkey()).toBe(oldPub);
    expect(store.isFrozen()).toBe(true);
    expect(store.load()).toEqual(before);
    db.close();
  });
});

describe("rotateAnchorKeypair: freeze races and exact rollback", () => {
  it("a freeze set while the Vault writes are in flight survives; only the pair rotates", async () => {
    const { db, store, gate, vault, oldPub } = await seededAnchor({ withPolicy: true });
    const before = store.load();
    const freezing: NimbusVault = {
      get: (k) => vault.get(k),
      set: async (k, v) => {
        await vault.set(k, v);
        if (k === POLICY_SIGNING_PRIVKEY) store.setFrozen(true);
      },
      delete: (k) => vault.delete(k),
      listKeys: (p) => vault.listKeys(p),
    };
    const r = await rotateAnchorKeypair({ vault: freezing, store, gate, nowMs: 20 });
    expect(r.outcome).toBe("done");
    expect(store.isFrozen()).toBe(true);
    expect(store.getAnchorPubkey()).toBe(oldPub);
    expect(store.load()).toEqual(before);
    expect(await vault.get(POLICY_SIGNING_PUBKEY)).not.toBe(oldPub);
    db.close();
  });

  it("a failure after the re-pin restores the pin row exactly (pubkey, pinned_at, source, frozen)", async () => {
    const { db, store, vault, oldPriv, oldPub } = await seededAnchor({ withPolicy: true });
    // A distinguishable pin row: source "pairing", pinned_at 5.
    store.pinAnchorPubkey(oldPub, "pairing", 5);
    const pinBefore = store.loadAnchorPin();
    const before = store.load();
    class ThrowingGate extends PolicyGate {
      override applyVerified(): boolean {
        throw new Error("apply failed");
      }
    }
    const gate = new ThrowingGate(store, BASELINE);
    const r = await rotateAnchorKeypair({ vault, store, gate, nowMs: 999 });
    expect(r.outcome).toBe("failed");
    expect(r.error).toContain("apply failed");
    expect(store.loadAnchorPin()).toEqual(pinBefore);
    expect(pinBefore).toEqual({ pubkey: oldPub, pinnedAt: 5, source: "pairing", frozen: false });
    expect(store.load()).toEqual(before);
    expect(await vault.get(POLICY_SIGNING_PRIVKEY)).toBe(oldPriv);
    expect(await vault.get(POLICY_SIGNING_PUBKEY)).toBe(oldPub);
    db.close();
  });
});
