import { randomBytes } from "node:crypto";

import { aesGcmDecrypt, aesGcmEncrypt, AES_GCM_IV_LEN as IV_LEN } from "../util/aes-gcm.ts";
import { DEFAULT_KDF, deriveArgon2Key, isAcceptedKdf, type KdfParams } from "../util/argon2-kdf.ts";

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

function toB64(b: Uint8Array | Buffer): string {
  return Buffer.from(b).toString("base64");
}

function fromB64(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s, "base64"));
}

function kdf(secret: string, salt: Uint8Array, p: KdfParams): Uint8Array {
  return deriveArgon2Key(new TextEncoder().encode(secret), salt, p);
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

/**
 * The passphrase (or recovery seed) given does not unwrap the archive's data key. The same failure
 * comes from a wrap that was altered after export; the message says the likely cause first.
 */
export class WrongArchiveKeyError extends Error {
  constructor(readonly keyKind: "passphrase" | "recovery seed") {
    super(
      `Wrong ${keyKind}: it does not open this archive. (An archive that was changed after it was written fails the same way.)`,
    );
    this.name = "WrongArchiveKeyError";
  }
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
  if (passphrase === undefined && seed === undefined) {
    throw new Error("decryptVaultManifest: either passphrase or seed must be provided");
  }
  const wrap = passphrase === undefined ? blob.wraps.seed : blob.wraps.passphrase;
  const kek = kdf(passphrase ?? seed ?? "", fromB64(wrap.salt), blob.kdf);
  let dek: Uint8Array;
  try {
    dek = aesGcmDecrypt(kek, fromB64(wrap.iv), fromB64(wrap.wrapped));
  } catch {
    // The cipher's own text for a key that does not fit is "Unsupported state or unable to
    // authenticate data", which tells the person at the prompt nothing they can act on.
    throw new WrongArchiveKeyError(passphrase === undefined ? "recovery seed" : "passphrase");
  }
  const plaintext = aesGcmDecrypt(dek, fromB64(blob.iv), fromB64(blob.ciphertext));
  return { plaintext: new TextDecoder().decode(plaintext), dek };
}
