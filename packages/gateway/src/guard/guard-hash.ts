import { blake3 } from "@noble/hashes/blake3.js";
import type { GuardKind } from "./extract.ts";

/**
 * The version of what makes a fingerprint: extraction (`extract.ts`), this hash and the winnowing (`winnow.ts`).
 * Bump it whenever any of them changes: stored fingerprints made under another version never match, so the boot
 * wipes and rebuilds them, as for a salt change.
 */
export const GUARD_ALGO_VERSION = 1;

/** `blake3(salt ‖ utf8(kind) ‖ 0x00 ‖ utf8(norm))`: the 32-byte fingerprint of one normalized candidate. */
export function guardHash(salt: Uint8Array, kind: GuardKind, norm: string): Uint8Array {
  const k = new TextEncoder().encode(kind);
  const n = new TextEncoder().encode(norm);
  const input = new Uint8Array(salt.length + k.length + 1 + n.length);
  input.set(salt, 0);
  input.set(k, salt.length);
  input[salt.length + k.length] = 0;
  input.set(n, salt.length + k.length + 1);
  return blake3(input);
}
