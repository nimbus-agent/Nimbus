import type { Database } from "bun:sqlite";
import { appendEgressEntry } from "./egress-ledger.ts";
import { redactEgressSummary } from "./egress-record.ts";

const SUMMARY = {
  "aws.profile_export": "request for the credential of the stored AWS profile",
  "sts.assume_role": "request for one temporary AWS credential",
  "vault.aws_creds": "request for one temporary AWS credential",
  "vault.lease_revoke": "request to end one temporary AWS credential",
} as const;

/**
 * The sole append site for `credential` egress rows (I29, `credential` class; static D54).
 *
 * Called by `connectors/lazy-mesh/iac-runner/iac-jit-aws.ts` BEFORE it asks AWS STS for a temporary credential and by
 * `iac-jit-vault.ts` beside it BEFORE each request to HashiCorp Vault, and by `connectors/lazy-mesh/aws-tool-credential.ts`
 * BEFORE the `aws` command that resolves a stored profile, after every local refusal has passed. Throwing here
 * aborts the request: fail-closed, no row means no request. `source_id` is the request's own name (for STS the session name,
 * which AWS records too); the summary is fixed text, never the role, a lease or a credential.
 */
export function recordCredentialEgress(
  db: Database,
  args: {
    readonly method: keyof typeof SUMMARY;
    readonly sourceId: string;
    readonly host: string;
    readonly now: number;
  },
): { rowHash: string } {
  return appendEgressEntry(db, {
    timestamp: args.now,
    sourceType: "credential",
    sourceId: args.sourceId,
    destination: args.host,
    method: args.method,
    payloadSummary: redactEgressSummary({ method: args.method, summary: SUMMARY[args.method] }),
    hitlStatus: "not_required",
    resultStatus: "authorized",
  });
}
