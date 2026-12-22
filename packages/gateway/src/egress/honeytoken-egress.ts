import type { Database } from "bun:sqlite";
import { caughtHoneytoken, HoneytokenBlockedError } from "../honeytoken/report.ts";
import { appendEgressEntry } from "./egress-ledger.ts";
import { redactEgressSummary } from "./egress-record.ts";

/**
 * I69: a prompt or a text to embed that holds a planted decoy never leaves for a remote model. One `blocked` ledger
 * row, then `HoneytokenBlockedError`. Every string of the request is read: messages, system text, tool results.
 */
export function refuseHoneytokenEgress(
  db: Database,
  request: unknown,
  row: { timestamp: number; sourceId: string; destination: string; method: string },
): void {
  if (!caughtHoneytoken(request, "model", row.destination)) return;
  appendEgressEntry(db, {
    ...row,
    sourceType: "model",
    payloadSummary: redactEgressSummary({ redacted: "honeytoken" }),
    hitlStatus: "not_required",
    resultStatus: "blocked",
  });
  throw new HoneytokenBlockedError();
}
