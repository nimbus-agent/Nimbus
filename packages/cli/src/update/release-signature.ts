import { createHash, createPublicKey, verify } from "node:crypto";

/**
 * Phase 9 slice 7b: `nimbus update` trusts a release's install script only through the release's
 * `SHA256SUMS`, and trusts that only through `SHA256SUMS.sig`, an Ed25519 signature by the updater
 * key over sha256(`nimbus-sha256sums v1\n<tag>\n` + SHA256SUMS), written by
 * `scripts/release/sign-sha256sums.ts`. The tag is inside the signed bytes, so an older release's
 * genuine checksums cannot be passed off as a newer tag's.
 */

/**
 * The updater public key, the same as the gateway's `UPDATER_PUBLIC_KEY_BASE64`
 * (packages/gateway/src/updater/public-key.ts; the CLI may not import the gateway, and a test pins
 * the two equal).
 */
export const UPDATER_PUBLIC_KEY_BASE64 = "U7/GT29afUsu28rHK0B1OBgHVub9fX4iCaC8zMCh6Bk=";

export const SHA256SUMS_SIGNATURE_DOMAIN = "nimbus-sha256sums v1";

/** DER prefix of an Ed25519 SubjectPublicKeyInfo; the 32 raw key bytes follow it. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function sha256sumsSignedDigest(tag: string, sums: Uint8Array): Uint8Array {
  return new Uint8Array(
    createHash("sha256")
      .update(`${SHA256SUMS_SIGNATURE_DOMAIN}\n${tag}\n`, "utf8")
      .update(sums)
      .digest(),
  );
}

/** True only for a well-formed signature by `publicKey` over this tag's checksums. */
export function verifySha256sumsSignature(
  tag: string,
  sums: Uint8Array,
  signatureBase64: string,
  publicKeyBase64: string = UPDATER_PUBLIC_KEY_BASE64,
): boolean {
  const raw = Buffer.from(publicKeyBase64, "base64");
  const sig = Buffer.from(signatureBase64.trim(), "base64");
  if (raw.length !== 32 || sig.length !== 64) return false;
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
      format: "der",
      type: "spki",
    });
    return verify(null, sha256sumsSignedDigest(tag, sums), key, sig);
  } catch {
    return false;
  }
}

/**
 * The sha256 SHA256SUMS lists for `name`: exactly one line `<64 hex>  <name>` (`sha256sum` text
 * mode) or `<64 hex> *<name>` (binary mode). None, or more than one, is an error.
 */
export function checksumFor(sums: string, name: string): string {
  const found: string[] = [];
  for (const line of sums.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (m?.[2] === name && m[1] !== undefined) found.push(m[1]);
  }
  if (found.length !== 1) {
    const countLabel = found.length === 0 ? "nowhere" : `${found.length} times`;
    throw new Error(`SHA256SUMS lists ${name} ${countLabel}`);
  }
  return found[0] as string;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
