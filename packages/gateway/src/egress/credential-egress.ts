import type { Database } from "bun:sqlite";
import { appendEgressEntry } from "./egress-ledger.ts";
import { redactEgressSummary } from "./egress-record.ts";

/**
 * The sole append site for `credential` egress rows (I29, `credential` class; static D54).
 *
 * Called by `connectors/lazy-mesh/iac-runner/iac-jit-aws.ts` BEFORE it asks AWS STS for a temporary credential, after
 * every local refusal has passed. Throwing here aborts the request: fail-closed, no row means no request. `source_id`
 * is the session name AWS records too; the summary is fixed text, never the role or a credential.
 */
export function recordCredentialEgress(
  db: Database,
  args: { readonly sessionName: string; readonly host: string; readonly now: number },
): { rowHash: string } {
  return appendEgressEntry(db, {
    timestamp: args.now,
    sourceType: "credential",
    sourceId: args.sessionName,
    destination: args.host,
    method: "sts.assume_role",
    payloadSummary: redactEgressSummary({
      method: "sts.assume_role",
      summary: "request for one temporary AWS credential",
    }),
    hitlStatus: "not_required",
    resultStatus: "authorized",
  });
}
