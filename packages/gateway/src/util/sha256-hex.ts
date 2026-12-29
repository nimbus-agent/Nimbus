import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical-json.ts";

/** SHA-256 in lower-case hex; a text is hashed as UTF-8. */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** What a signed or approved object is compared by: the hash of its canonical JSON (keys sorted, no white space). */
export function canonicalSha256(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
