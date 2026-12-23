import { createCipheriv, createDecipheriv } from "node:crypto";

export const AES_GCM_IV_LEN = 12;
export const AES_GCM_TAG_LEN = 16;

/** AES-256-GCM; the 16-byte tag is appended to the ciphertext. `aad` is authenticated, not stored. */
export function aesGcmEncrypt(
  key: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: AES_GCM_TAG_LEN });
  if (aad !== undefined) cipher.setAAD(aad);
  const out = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return new Uint8Array(Buffer.concat([out, cipher.getAuthTag()]));
}

/** Inverse of {@link aesGcmEncrypt}; throws when the key, the data or `aad` differs. */
export function aesGcmDecrypt(
  key: Uint8Array,
  iv: Uint8Array,
  ctWithTag: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  const ct = ctWithTag.subarray(0, ctWithTag.length - AES_GCM_TAG_LEN);
  const tag = ctWithTag.subarray(ctWithTag.length - AES_GCM_TAG_LEN);
  // Pin the GCM tag length: without authTagLength, Node accepts truncated
  // (4..16-byte) auth tags at setAuthTag; pinning it rejects them.
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: AES_GCM_TAG_LEN });
  if (aad !== undefined) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return new Uint8Array(Buffer.concat([decipher.update(ct), decipher.final()]));
}
