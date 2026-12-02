/**
 * The CLI's copy of the gateway's `ipc/proof/ipc-proof-crypto.ts` (the CLI may not import the
 * gateway); `scripts/ci/ipc-proof-parity.test.ts` holds the two equal.
 *
 * The proven local channel's crypto (design `2026-12-02-ipc-secret-channel-design.md` §5.2).
 *
 * Encodings are pinned exactly, so the CLI's copy and the desktop bridge's Rust code compute the
 * same bytes (shared fixed vectors in each test): the key and nonces are 32 bytes, written as
 * exactly 64 lowercase hex characters; a proof is HMAC-SHA256 over
 * `UTF-8(label) ‖ 0x00 ‖ clientNonce ‖ serverNonce`, every part after the label fixed length.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const PROOF_LABEL_SERVER = "nimbus-ipc-v1/server";
export const PROOF_LABEL_CLIENT = "nimbus-ipc-v1/client";

const HEX32 = /^[0-9a-f]{64}$/;

/** Exactly 64 lowercase hex characters → 32 bytes; anything else (any type) → `undefined`. */
export function parseHex32(value: unknown): Uint8Array | undefined {
  if (typeof value !== "string" || !HEX32.test(value)) return undefined;
  return Uint8Array.from(Buffer.from(value, "hex"));
}

export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export function newNonce(): Uint8Array {
  return Uint8Array.from(randomBytes(32));
}

export function computeProof(
  key: Uint8Array,
  label: string,
  clientNonce: Uint8Array,
  serverNonce: Uint8Array,
): Uint8Array {
  const mac = createHmac("sha256", key);
  mac.update(Buffer.from(label, "utf8"));
  mac.update(Uint8Array.of(0));
  mac.update(clientNonce);
  mac.update(serverNonce);
  return Uint8Array.from(mac.digest());
}

export function proofMatches(expected: Uint8Array, received: Uint8Array): boolean {
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/**
 * The key file's name for one socket: two gateways sharing a data dir (tests, a socket override)
 * never rotate each other's key. Windows pipe names are case-insensitive, so the path is
 * lower-cased there before hashing.
 */
export function proofKeyFileName(socketPath: string, platform: NodeJS.Platform): string {
  const canonical = platform === "win32" ? socketPath.toLowerCase() : socketPath;
  const id = createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
  return `ipc-proof-${id}.key`;
}
