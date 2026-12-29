import { createHash } from "node:crypto";
// NOSONAR S1874: the same deprecated export `index-format.ts` signs with, for the same reason.
import { canonicalize } from "@nimbus-dev/sdk"; // NOSONAR S1874

/** SHA-256 (hex) of the canonical JSON: formatting and the order of the keys never count. */
export function canonicalDigest(value: unknown): string {
  return createHash("sha256").update(canonicalize(value)).digest("hex"); // NOSONAR S1874
}
