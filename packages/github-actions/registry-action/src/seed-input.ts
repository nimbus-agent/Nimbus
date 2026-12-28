/** Reads a signing key input: the base64 of a 32-byte Ed25519 seed. It never appears in a message. */

const SEED_RE = /^[A-Za-z0-9+/]{43}=$/;

/**
 * The 32-byte seed in `raw`. A malformed key is refused with `refusal`, which the caller words
 * for its own input and which does not repeat the value.
 */
export function parseSeedInput(raw: string, refusal: string): Uint8Array {
  const s = raw.trim();
  if (!SEED_RE.test(s)) throw new Error(refusal);
  return new Uint8Array(Buffer.from(s, "base64"));
}
