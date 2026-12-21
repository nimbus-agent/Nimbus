import { describe, expect, it } from "bun:test";
import nacl from "tweetnacl";
import type { VaultReader, VaultWriter } from "../vault/nimbus-vault.ts";
import { encodeBase64 } from "./base64.ts";
import {
  ensureVaultEd25519Keypair,
  generateEd25519Keypair,
  isMatchingKeypair,
  rotateVaultEd25519Keypair,
} from "./ed25519.ts";

describe("generateEd25519Keypair", () => {
  it("returns a 32-byte seed and a 32-byte public key", () => {
    const { privkey, pubkey } = generateEd25519Keypair();
    expect(privkey).toHaveLength(32);
    expect(pubkey).toHaveLength(32);
  });

  it("returns a fresh keypair each call", () => {
    const a = generateEd25519Keypair();
    const b = generateEd25519Keypair();
    expect(Buffer.from(a.privkey).toString("hex")).not.toBe(Buffer.from(b.privkey).toString("hex"));
  });

  it("emits a seed tweetnacl expands to the SAME public key", () => {
    // The seed/pubkey pairing is the load-bearing property: the Vault stores the seed, and
    // `nacl.sign.keyPair.fromSeed` is what every signing site re-derives the pair from.
    const { privkey, pubkey } = generateEd25519Keypair();
    const derived = nacl.sign.keyPair.fromSeed(privkey);
    expect(Buffer.from(derived.publicKey).toString("hex")).toBe(
      Buffer.from(pubkey).toString("hex"),
    );
  });

  it("produces a keypair that round-trips a detached signature", () => {
    const { privkey, pubkey } = generateEd25519Keypair();
    const pair = nacl.sign.keyPair.fromSeed(privkey);
    const msg = new TextEncoder().encode("nimbus");
    const sig = nacl.sign.detached(msg, pair.secretKey);
    expect(nacl.sign.detached.verify(msg, sig, pubkey)).toBe(true);
  });
});

const PRIV = "test.signing.privkey";
const PUB = "test.signing.pubkey";

/**
 * In-memory Vault holding only the two capabilities the resolver is typed against. `store` is
 * `unknown`-valued so a test can plant a value of the wrong TYPE, which a real Vault never
 * returns but a corrupted one is exactly what the resolver must survive.
 */
function memoryVault(): { vault: VaultReader & VaultWriter; store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  const vault: VaultReader & VaultWriter = {
    get: async (k) => (store.get(k) ?? null) as string | null,
    set: async (k, v) => {
      store.set(k, v);
    },
  };
  return { vault, store };
}

/** A stored pair is consistent when the pubkey is the one the seed derives. */
function derivesPubkey(privkeyB64: string, pubkeyB64: string): boolean {
  const seed = Buffer.from(privkeyB64, "base64");
  return encodeBase64(nacl.sign.keyPair.fromSeed(seed).publicKey) === pubkeyB64;
}

describe("ensureVaultEd25519Keypair", () => {
  it("generates, stores under the GIVEN names and returns a consistent pair on first use", async () => {
    const { vault, store } = memoryVault();
    const kp = await ensureVaultEd25519Keypair(vault, PRIV, PUB);
    expect(Buffer.from(kp.privkeyB64, "base64")).toHaveLength(32);
    expect(Buffer.from(kp.pubkeyB64, "base64")).toHaveLength(32);
    expect(derivesPubkey(kp.privkeyB64, kp.pubkeyB64)).toBe(true);
    // Exactly the two caller-named keys and nothing else: the names are the caller's, never ours.
    expect([...store.keys()].sort()).toEqual([PRIV, PUB].sort());
    expect(store.get(PRIV)).toBe(kp.privkeyB64);
    expect(store.get(PUB)).toBe(kp.pubkeyB64);
  });

  it("reuses a stored consistent pair without rewriting it", async () => {
    const { vault, store } = memoryVault();
    const first = await ensureVaultEd25519Keypair(vault, PRIV, PUB);
    let writes = 0;
    const counting: VaultReader & VaultWriter = {
      get: vault.get,
      set: async (k, v) => {
        writes += 1;
        await vault.set(k, v);
      },
    };
    expect(await ensureVaultEd25519Keypair(counting, PRIV, PUB)).toEqual(first);
    expect(writes).toBe(0);
    expect(store.get(PRIV)).toBe(first.privkeyB64);
  });

  it("keeps two key-name pairs in one Vault independent", async () => {
    const { vault } = memoryVault();
    const a = await ensureVaultEd25519Keypair(vault, "a.privkey", "a.pubkey");
    const b = await ensureVaultEd25519Keypair(vault, "b.privkey", "b.pubkey");
    expect(b.privkeyB64).not.toBe(a.privkeyB64);
    expect(await ensureVaultEd25519Keypair(vault, "a.privkey", "a.pubkey")).toEqual(a);
    expect(await ensureVaultEd25519Keypair(vault, "b.privkey", "b.pubkey")).toEqual(b);
  });

  it("regenerates a mismatched pair (a seed from one keypair beside a pubkey from another)", async () => {
    const { vault, store } = memoryVault();
    const good = await ensureVaultEd25519Keypair(vault, PRIV, PUB);
    const foreign = await ensureVaultEd25519Keypair(memoryVault().vault, PRIV, PUB);
    store.set(PUB, foreign.pubkeyB64); // both halves are well-formed 32-byte keys
    const fixed = await ensureVaultEd25519Keypair(vault, PRIV, PUB);
    expect(fixed.privkeyB64).not.toBe(good.privkeyB64);
    expect(fixed.pubkeyB64).not.toBe(foreign.pubkeyB64);
    expect(derivesPubkey(fixed.privkeyB64, fixed.pubkeyB64)).toBe(true);
    expect(store.get(PRIV)).toBe(fixed.privkeyB64);
    expect(store.get(PUB)).toBe(fixed.pubkeyB64);
  });

  it.each([
    ["the privkey is missing", PRIV, null],
    ["the pubkey is missing", PUB, null],
    ["the privkey decodes to the wrong length", PRIV, encodeBase64(new Uint8Array(31))],
    ["the pubkey decodes to the wrong length", PUB, encodeBase64(new Uint8Array(33))],
    ["the privkey is not base64 at all", PRIV, "not-valid-base64-!!!"],
    ["the stored value is not even a string", PRIV, 12345],
  ])("regenerates instead of throwing when %s", async (_label, key, planted) => {
    const { vault, store } = memoryVault();
    const before = await ensureVaultEd25519Keypair(vault, PRIV, PUB);
    if (planted === null) store.delete(key);
    else store.set(key, planted);
    const after = await ensureVaultEd25519Keypair(vault, PRIV, PUB);
    expect(after.privkeyB64).not.toBe(before.privkeyB64);
    expect(derivesPubkey(after.privkeyB64, after.pubkeyB64)).toBe(true);
    expect(store.get(PRIV)).toBe(after.privkeyB64);
    expect(store.get(PUB)).toBe(after.pubkeyB64);
  });

  it("propagates a Vault read failure rather than minting over an unreadable entry", async () => {
    let wrote = false;
    const broken: VaultReader & VaultWriter = {
      get: async () => {
        throw new Error("keychain locked");
      },
      set: async () => {
        wrote = true;
      },
    };
    await expect(ensureVaultEd25519Keypair(broken, PRIV, PUB)).rejects.toThrow("keychain locked");
    expect(wrote).toBe(false);
  });
});

describe("rotateVaultEd25519Keypair", () => {
  function mapVault(failSetOf?: string) {
    const m = new Map<string, string>();
    const vault: VaultReader & VaultWriter & { delete(k: string): Promise<void> } = {
      get: async (k: string) => m.get(k) ?? null,
      set: async (k: string, v: string) => {
        if (k === failSetOf) throw new Error("keychain refused");
        m.set(k, v);
      },
      delete: async (k: string) => {
        m.delete(k);
      },
    };
    return { m, vault };
  }

  it("writes the public key before the seed", async () => {
    const order: string[] = [];
    const { m, vault } = mapVault();
    const set = vault.set;
    vault.set = async (k, v) => {
      order.push(k);
      await set(k, v);
    };
    await rotateVaultEd25519Keypair(vault, "p.priv", "p.pub");
    expect(order).toEqual(["p.pub", "p.priv"]);
    expect(m.size).toBe(2);
  });

  it("a failed seed write deletes the new public key, so nothing verifies, and throws", async () => {
    const { m, vault } = mapVault("p.priv");
    const old = generateEd25519Keypair();
    m.set("p.priv", encodeBase64(old.privkey));
    m.set("p.pub", encodeBase64(old.pubkey));
    await expect(rotateVaultEd25519Keypair(vault, "p.priv", "p.pub")).rejects.toThrow(
      "keychain refused",
    );
    expect(m.get("p.pub")).toBeUndefined();
  });

  it("counts a lone leftover public key as a pair", async () => {
    const { m, vault } = mapVault();
    m.set("p.pub", encodeBase64(generateEd25519Keypair().pubkey));
    expect((await rotateVaultEd25519Keypair(vault, "p.priv", "p.pub")).hadPair).toBe(true);
  });

  it("returns the old public key, and hadPair false on an empty Vault", async () => {
    const { m, vault } = mapVault();
    const old = encodeBase64(generateEd25519Keypair().pubkey);
    m.set("p.pub", old);
    expect((await rotateVaultEd25519Keypair(vault, "p.priv", "p.pub")).oldPubkeyB64).toBe(old);
    expect(m.get("p.pub")).not.toBe(old);
    const empty = mapVault();
    expect(await rotateVaultEd25519Keypair(empty.vault, "p.priv", "p.pub")).toEqual({
      oldPubkeyB64: null,
      hadPair: false,
    });
  });

  it("a pair that does not read back as written deletes the public key and throws", async () => {
    const { m, vault } = mapVault();
    // The seed write "lands" as something else (a Vault that silently drops the value).
    vault.set = async (k, v) => {
      m.set(k, k === "p.priv" ? "dropped" : v);
    };
    await expect(rotateVaultEd25519Keypair(vault, "p.priv", "p.pub")).rejects.toThrow(
      'the rotated keypair under "p.pub" did not read back as written',
    );
    expect(m.get("p.pub")).toBeUndefined();
  });

  it("a failed fail-closed delete is reported alongside the original failure", async () => {
    const { vault } = mapVault("p.priv");
    vault.delete = async () => {
      throw new Error("delete denied");
    };
    const caught = await rotateVaultEd25519Keypair(vault, "p.priv", "p.pub").catch((e) => e);
    expect(caught).toBeInstanceOf(Error);
    const message = caught instanceof Error ? caught.message : "";
    expect(message).toContain("keychain refused");
    expect(message).toContain('deleting "p.pub" to fail closed also failed: delete denied');
    expect(caught instanceof Error ? caught.cause : undefined).toBeInstanceOf(Error);
  });

  it("non-Error throws from the seed write and the delete are stringified", async () => {
    const { vault } = mapVault();
    vault.set = async (k) => {
      if (k === "p.priv") throw "seed-write-refused";
    };
    vault.delete = async () => {
      throw "delete-refused";
    };
    await expect(rotateVaultEd25519Keypair(vault, "p.priv", "p.pub")).rejects.toThrow(
      'seed-write-refused; deleting "p.pub" to fail closed also failed: delete-refused',
    );
  });

  it("a non-Error seed-write failure is rethrown as-is after the delete", async () => {
    const { m, vault } = mapVault();
    vault.set = async (k, v) => {
      if (k === "p.priv") throw "seed-write-refused";
      m.set(k, v);
    };
    await expect(rotateVaultEd25519Keypair(vault, "p.priv", "p.pub")).rejects.toBe(
      "seed-write-refused",
    );
    expect(m.get("p.pub")).toBeUndefined();
  });
});

describe("isMatchingKeypair", () => {
  it("is true only for a seed and the public key it derives", () => {
    const a = generateEd25519Keypair();
    const b = generateEd25519Keypair();
    expect(isMatchingKeypair(encodeBase64(a.privkey), encodeBase64(a.pubkey))).toBe(true);
    expect(isMatchingKeypair(encodeBase64(a.privkey), encodeBase64(b.pubkey))).toBe(false);
  });

  it("is false (never throws) for a seed of the wrong length", () => {
    expect(isMatchingKeypair("AAAA", encodeBase64(generateEd25519Keypair().pubkey))).toBe(false);
  });
});
