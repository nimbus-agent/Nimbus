/** Reads the index signing key, which never appears in a message. */

const ROOT_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;

/**
 * The 32-byte seed in the `root-key` input. A malformed key is refused with a message that does
 * not repeat it.
 */
export function parseRootKey(raw: string): Uint8Array {
  const s = raw.trim();
  if (!ROOT_KEY_RE.test(s)) {
    throw new Error(
      'input "root-key" is not a registry root key: expected the base64 of a 32-byte Ed25519 seed, as `nimbus registry maintain init` writes it',
    );
  }
  return new Uint8Array(Buffer.from(s, "base64"));
}
