import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { LOCAL_ONLY_SYNC_SERVICES } from "../egress/sync-egress.ts";
import { findHoneytokensIn, redactHoneytokensIn } from "./match.ts";
import { reportHoneytokenHit } from "./report.ts";

/**
 * An item to index with every planted decoy replaced, and the sighting reported (I69): a decoy that shows up in a
 * cloud service got there from this machine. An item of a local-only service is kept as it is: the planted file
 * itself may be indexed, and that is no leak.
 */
export function withoutHoneytokens<T extends { service: string; externalId: string }>(row: T): T {
  if (LOCAL_ONLY_SYNC_SERVICES.has(row.service)) return row;
  const ids = findHoneytokensIn(row);
  if (ids.length === 0) return row;
  reportHoneytokenHit(ids, "index", `${row.service}:${row.externalId}`);
  const clean = redactHoneytokensIn(row);
  if (clean.externalId === row.externalId) return clean;
  // Two items whose ids differ only in their decoys stay two items.
  const own = bytesToHex(blake3(new TextEncoder().encode(row.externalId))).slice(0, 16);
  return { ...clean, externalId: `${clean.externalId}#${own}` };
}
