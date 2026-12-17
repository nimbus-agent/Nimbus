import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { argon2id } from "@noble/hashes/argon2.js";

export type KdfParams = { t: number; m: number; p: number };
const DEFAULT_KDF: KdfParams = { t: 3, m: 64 * 1024, p: 1 };

export type VaultManifestBlob = {
  version: 1;
  iv: string;
  ciphertext: string;
  wraps: {
    passphrase: { salt: string; iv: string; wrapped: string };
    seed: { salt: string; iv: string; wrapped: string };
  };
  kdf: KdfParams;
};

const DEK_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;

function toB64(b: Uint8Array | Buffer): string {
  return Buffer.from(b).toString("base64");
}

function fromB64(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s, "base64"));
}

function kdf(secret: string, salt: Uint8Array, p: KdfParams): Uint8Array {
  return argon2id(new TextEncoder().encode(secret), salt, {
    t: p.t,
    m: p.m,
    p: p.p,
    dkLen: DEK_LEN,
  });
}

function aesGcmEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_LEN });
  const out = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return new Uint8Array(Buffer.concat([out, cipher.getAuthTag()]));
}

function aesGcmDecrypt(key: Uint8Array, iv: Uint8Array, ctWithTag: Uint8Array): Uint8Array {
  const ct = ctWithTag.subarray(0, ctWithTag.length - TAG_LEN);
  const tag = ctWithTag.subarray(ctWithTag.length - TAG_LEN);
  // Pin the GCM tag length: without authTagLength, Node accepts truncated
  // (4..16-byte) auth tags at setAuthTag; pinning to TAG_LEN rejects them.
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_LEN });
  decipher.setAuthTag(tag);
  return new Uint8Array(Buffer.concat([decipher.update(ct), decipher.final()]));
}

/**
 * Synchronous, like every primitive it calls: `argon2id` and the AES-GCM cipher are both
 * blocking CPU work, so an `async` signature here only wrapped the result in a Promise. A throw
 * still reaches `runDataExport`'s caller as a rejection, because that function is `async`.
 */
export function encryptVaultManifest(input: {
  plaintext: string;
  passphrase: string;
  seed: string;
  kdfParams?: KdfParams;
}): VaultManifestBlob {
  return encryptVaultManifestWithKey(input).blob;
}

/**
 * {@link encryptVaultManifest}, also returning the backup's data key, so the index payload
 * (`index-stream-crypto.ts`) is encrypted under a subkey of the same key: either the passphrase or
 * the recovery seed then opens both.
 */
export function encryptVaultManifestWithKey(input: {
  plaintext: string;
  passphrase: string;
  seed: string;
  kdfParams?: KdfParams;
}): { blob: VaultManifestBlob; dek: Uint8Array } {
  const p = input.kdfParams ?? DEFAULT_KDF;
  const dek = new Uint8Array(randomBytes(DEK_LEN));
  const iv = new Uint8Array(randomBytes(IV_LEN));
  const ct = aesGcmEncrypt(dek, iv, new TextEncoder().encode(input.plaintext));

  const passSalt = new Uint8Array(randomBytes(16));
  const passKek = kdf(input.passphrase, passSalt, p);
  const passIv = new Uint8Array(randomBytes(IV_LEN));
  const passWrapped = aesGcmEncrypt(passKek, passIv, dek);

  const seedSalt = new Uint8Array(randomBytes(16));
  const seedKek = kdf(input.seed, seedSalt, p);
  const seedIv = new Uint8Array(randomBytes(IV_LEN));
  const seedWrapped = aesGcmEncrypt(seedKek, seedIv, dek);

  const blob: VaultManifestBlob = {
    version: 1,
    iv: toB64(iv),
    ciphertext: toB64(ct),
    wraps: {
      passphrase: { salt: toB64(passSalt), iv: toB64(passIv), wrapped: toB64(passWrapped) },
      seed: { salt: toB64(seedSalt), iv: toB64(seedIv), wrapped: toB64(seedWrapped) },
    },
    kdf: p,
  };
  return { blob, dek };
}

const ACCEPTED_KDF_PROFILES_BACKING: KdfParams[] = [{ t: 3, m: 64 * 1024, p: 1 }];

function isAcceptedKdf(p: KdfParams): boolean {
  return ACCEPTED_KDF_PROFILES_BACKING.some(
    (profile) => profile.t === p.t && profile.m === p.m && profile.p === p.p,
  );
}

export function _addTestKdfProfile(profile: KdfParams): () => void {
  ACCEPTED_KDF_PROFILES_BACKING.push(profile);
  return () => {
    const idx = ACCEPTED_KDF_PROFILES_BACKING.findIndex(
      (p) => p.t === profile.t && p.m === profile.m && p.p === profile.p,
    );
    if (idx > 0) ACCEPTED_KDF_PROFILES_BACKING.splice(idx, 1);
  };
}

/** Synchronous for the same reason as {@link encryptVaultManifest}; every failure is a throw. */
export function decryptVaultManifest(
  blob: VaultManifestBlob,
  key: { passphrase?: string; seed?: string },
): string {
  return decryptVaultManifestWithKey(blob, key).plaintext;
}

/** {@link decryptVaultManifest}, also returning the data key that opens the index payload. */
export function decryptVaultManifestWithKey(
  blob: VaultManifestBlob,
  key: { passphrase?: string; seed?: string },
): { plaintext: string; dek: Uint8Array } {
  if (!isAcceptedKdf(blob.kdf)) {
    throw new Error(
      `decryptVaultManifest: kdf params not in allowlist (got t=${String(blob.kdf.t)} m=${String(blob.kdf.m)} p=${String(blob.kdf.p)})`,
    );
  }
  const { passphrase, seed } = key;
  let dek: Uint8Array;
  if (passphrase === undefined) {
    if (seed === undefined) {
      throw new Error("decryptVaultManifest: either passphrase or seed must be provided");
    }
    const kek = kdf(seed, fromB64(blob.wraps.seed.salt), blob.kdf);
    dek = aesGcmDecrypt(kek, fromB64(blob.wraps.seed.iv), fromB64(blob.wraps.seed.wrapped));
  } else {
    const kek = kdf(passphrase, fromB64(blob.wraps.passphrase.salt), blob.kdf);
    dek = aesGcmDecrypt(
      kek,
      fromB64(blob.wraps.passphrase.iv),
      fromB64(blob.wraps.passphrase.wrapped),
    );
  }
  const plaintext = aesGcmDecrypt(dek, fromB64(blob.iv), fromB64(blob.ciphertext));
  return { plaintext: new TextDecoder().decode(plaintext), dek };
}
