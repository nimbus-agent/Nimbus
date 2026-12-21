import { describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { isMatchingKeypair } from "../util/ed25519.ts";
import {
  ensureShareKeypair,
  rotateShareKeypair,
  SHARE_SIGNING_PRIVKEY,
  SHARE_SIGNING_PUBKEY,
  signBytesWithShareKey,
} from "./share-keypair.ts";

function fakeVault() {
  const m = new Map<string, string>();
  const vault: NimbusVault = {
    get: async (k: string) => m.get(k) ?? null,
    set: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    listKeys: async () => [...m.keys()],
  };
  return { store: m, vault };
}

describe("ensureShareKeypair", () => {
  test("generates and persists a 32-byte keypair on first call", async () => {
    const v = fakeVault();
    const kp = await ensureShareKeypair(v.vault);
    expect(Buffer.from(kp.pubkeyB64, "base64")).toHaveLength(32);
    expect(v.store.get(SHARE_SIGNING_PRIVKEY)).toBe(kp.privkeyB64);
    expect(v.store.get(SHARE_SIGNING_PUBKEY)).toBe(kp.pubkeyB64);
  });
  test("reuses persisted material on subsequent calls", async () => {
    const v = fakeVault();
    const a = await ensureShareKeypair(v.vault);
    const b = await ensureShareKeypair(v.vault);
    expect(b).toEqual(a);
  });
  test("regenerates when the persisted pubkey does not match the persisted privkey", async () => {
    const v = fakeVault();
    const a = await ensureShareKeypair(v.vault);
    // Corrupt the Vault: keep a's privkey but replace the pubkey with a DIFFERENT valid 32-byte key.
    const other = await ensureShareKeypair(fakeVault().vault);
    await v.vault.set(SHARE_SIGNING_PUBKEY, other.pubkeyB64);
    const b = await ensureShareKeypair(v.vault);
    // The mismatched pair is rejected and a fresh, self-consistent keypair is generated + stored.
    expect(b.privkeyB64).not.toBe(a.privkeyB64);
    expect(v.store.get(SHARE_SIGNING_PRIVKEY)).toBe(b.privkeyB64);
    expect(v.store.get(SHARE_SIGNING_PUBKEY)).toBe(b.pubkeyB64);
  });
});

describe("signBytesWithShareKey", () => {
  test("the signature verifies with the returned public key and the seed is not in the result", async () => {
    const v = fakeVault();
    const bytes = new TextEncoder().encode("some bytes to sign");
    const out = await signBytesWithShareKey(v.vault, bytes);
    expect(Object.keys(out).sort()).toEqual(["pubkeyB64", "sigB64"]);
    const ok = nacl.sign.detached.verify(
      bytes,
      new Uint8Array(Buffer.from(out.sigB64, "base64")),
      new Uint8Array(Buffer.from(out.pubkeyB64, "base64")),
    );
    expect(ok).toBe(true);
    const seed = v.store.get(SHARE_SIGNING_PRIVKEY) ?? "";
    expect(JSON.stringify(out)).not.toContain(seed);
  });
  test("a different message does not verify under the same signature", async () => {
    const v = fakeVault();
    const out = await signBytesWithShareKey(v.vault, new TextEncoder().encode("a"));
    const ok = nacl.sign.detached.verify(
      new TextEncoder().encode("b"),
      new Uint8Array(Buffer.from(out.sigB64, "base64")),
      new Uint8Array(Buffer.from(out.pubkeyB64, "base64")),
    );
    expect(ok).toBe(false);
  });
});

describe("rotateShareKeypair", () => {
  test("replaces a valid pair and returns the old public key's fingerprint", async () => {
    const v = fakeVault();
    const old = await ensureShareKeypair(v.vault);
    const r = await rotateShareKeypair(v.vault);
    expect(r.oldFingerprint).toBe(publisherKeyFingerprint(old.pubkeyB64));
    const priv = v.store.get(SHARE_SIGNING_PRIVKEY) ?? "";
    const pub = v.store.get(SHARE_SIGNING_PUBKEY) ?? "";
    expect(priv).not.toBe(old.privkeyB64);
    expect(pub).not.toBe(old.pubkeyB64);
    expect(isMatchingKeypair(priv, pub)).toBe(true);
    // The result carries neither the old nor the new seed.
    expect(JSON.stringify(r)).not.toContain(priv);
    expect(JSON.stringify(r)).not.toContain(old.privkeyB64);
    // The next signing uses the new pair.
    expect((await ensureShareKeypair(v.vault)).pubkeyB64).toBe(pub);
  });
  test("writes a pair and returns a null fingerprint when none existed", async () => {
    const v = fakeVault();
    const r = await rotateShareKeypair(v.vault);
    expect(r.oldFingerprint).toBeNull();
    expect(
      isMatchingKeypair(
        v.store.get(SHARE_SIGNING_PRIVKEY) ?? "",
        v.store.get(SHARE_SIGNING_PUBKEY) ?? "",
      ),
    ).toBe(true);
  });
});
