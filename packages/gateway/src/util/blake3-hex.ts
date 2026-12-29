import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/** BLAKE3 of a text's UTF-8 bytes, in lower-case hex. */
export function blake3Hex(text: string): string {
  return bytesToHex(blake3(new TextEncoder().encode(text)));
}
