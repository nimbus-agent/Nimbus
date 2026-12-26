import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { _addTestKdfProfile } from "../util/argon2-kdf.ts";
import {
  decryptVaultManifest,
  encryptVaultManifest,
  WrongArchiveKeyError,
} from "./data-vault-crypto.ts";

const PLAINTEXT = '[{"key":"github.pat","value":"secret_value_xyz"}]';
const PASSPHRASE = "correct horse battery staple";
const SEED =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

const FAST_KDF = { t: 1, m: 1024, p: 1 } as const;

describe("envelope encryption", () => {
  let restoreKdf: () => void;
  beforeAll(() => {
    restoreKdf = _addTestKdfProfile({ ...FAST_KDF });
  });
  afterAll(() => {
    restoreKdf();
  });

  test("round-trips plaintext via passphrase", () => {
    const blob = encryptVaultManifest({
      plaintext: PLAINTEXT,
      passphrase: PASSPHRASE,
      seed: SEED,
      kdfParams: FAST_KDF,
    });
    const out = decryptVaultManifest(blob, { passphrase: PASSPHRASE });
    expect(out).toBe(PLAINTEXT);
  });

  test("round-trips plaintext via seed", () => {
    const blob = encryptVaultManifest({
      plaintext: PLAINTEXT,
      passphrase: PASSPHRASE,
      seed: SEED,
      kdfParams: FAST_KDF,
    });
    const out = decryptVaultManifest(blob, { seed: SEED });
    expect(out).toBe(PLAINTEXT);
  });

  test("wrong passphrase fails to decrypt", () => {
    const blob = encryptVaultManifest({
      plaintext: PLAINTEXT,
      passphrase: PASSPHRASE,
      seed: SEED,
      kdfParams: FAST_KDF,
    });
    expect(() => decryptVaultManifest(blob, { passphrase: "wrong" })).toThrow();
  });

  test("a wrong passphrase or seed is named as such, not as the cipher's own error", () => {
    const blob = encryptVaultManifest({
      plaintext: PLAINTEXT,
      passphrase: PASSPHRASE,
      seed: SEED,
      kdfParams: FAST_KDF,
    });
    const tryWith = (key: { passphrase?: string; seed?: string }): unknown => {
      try {
        decryptVaultManifest(blob, key);
      } catch (e) {
        return e;
      }
      return undefined;
    };
    const byPass = tryWith({ passphrase: "wrong" });
    expect(byPass).toBeInstanceOf(WrongArchiveKeyError);
    expect((byPass as Error).message).toBe(
      "Wrong passphrase: it does not open this archive. (An archive that was changed after it was written fails the same way.)",
    );
    const bySeed = tryWith({ seed: "not the seed" });
    expect(bySeed).toBeInstanceOf(WrongArchiveKeyError);
    expect((bySeed as Error).message).toStartWith("Wrong recovery seed:");
    // Neither message carries what was typed.
    expect((byPass as Error).message).not.toContain('wrong"');
    expect((bySeed as Error).message).not.toContain("not the seed");
  });

  test("the right passphrase over a changed payload is NOT called a wrong passphrase", () => {
    const blob = encryptVaultManifest({
      plaintext: PLAINTEXT,
      passphrase: PASSPHRASE,
      seed: SEED,
      kdfParams: FAST_KDF,
    });
    const tampered = {
      ...blob,
      ciphertext: blob.ciphertext.replace(/^./, (c) => (c === "a" ? "b" : "a")),
    };
    let caught: unknown;
    try {
      decryptVaultManifest(tampered, { passphrase: PASSPHRASE });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(WrongArchiveKeyError);
  });

  test("tampered ciphertext is rejected by AES-GCM auth tag", () => {
    const blob = encryptVaultManifest({
      plaintext: PLAINTEXT,
      passphrase: PASSPHRASE,
      seed: SEED,
      kdfParams: FAST_KDF,
    });
    const tampered = {
      ...blob,
      ciphertext: blob.ciphertext.replace(/^./, (c) => (c === "a" ? "b" : "a")),
    };
    expect(() => decryptVaultManifest(tampered, { passphrase: PASSPHRASE })).toThrow();
  });

  test("rejects when neither passphrase nor seed is provided", () => {
    const blob = encryptVaultManifest({
      plaintext: PLAINTEXT,
      passphrase: PASSPHRASE,
      seed: SEED,
      kdfParams: FAST_KDF,
    });
    expect(() => decryptVaultManifest(blob, {})).toThrow(
      /either passphrase or seed must be provided/i,
    );
  });
});

describe("decryptVaultManifest — KDF allowlist (S2-F10)", () => {
  let restoreKdf: () => void;
  beforeAll(() => {
    restoreKdf = _addTestKdfProfile({ ...FAST_KDF });
  });
  afterAll(() => {
    restoreKdf();
  });

  test("rejects bundles with attacker-substituted weak KDF parameters", () => {
    const blob = encryptVaultManifest({
      plaintext: PLAINTEXT,
      passphrase: PASSPHRASE,
      seed: SEED,
      kdfParams: FAST_KDF,
    });
    const tampered = { ...blob, kdf: { t: 1, m: 8, p: 1 } };
    expect(() => decryptVaultManifest(tampered, { passphrase: PASSPHRASE })).toThrow(
      /kdf params not in allowlist/i,
    );
  });

  test("rejects bundles with deeply weak KDF parameters", () => {
    const blob = encryptVaultManifest({
      plaintext: PLAINTEXT,
      passphrase: PASSPHRASE,
      seed: SEED,
      kdfParams: FAST_KDF,
    });
    const tampered = { ...blob, kdf: { t: 1, m: 1, p: 1 } };
    expect(() => decryptVaultManifest(tampered, { passphrase: PASSPHRASE })).toThrow(
      /kdf params not in allowlist/i,
    );
  });

  test("accepts the DEFAULT_KDF profile (production)", () => {
    const blob = encryptVaultManifest({
      plaintext: "x",
      passphrase: PASSPHRASE,
      seed: SEED,
    });
    const out = decryptVaultManifest(blob, { passphrase: PASSPHRASE });
    expect(out).toBe("x");
  }, 30_000);
});
