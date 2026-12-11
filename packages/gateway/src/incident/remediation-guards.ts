import type { ProposalRow } from "./proposal-store.ts";

/** The refusals of the incident engine's remediation (`remediation.ts`, I57 (b)). */
export class RemediationError extends Error {
  constructor(
    readonly code:
      | "ERR_ADVISORY_MODE"
      | "ERR_REMEDIATION_UNAVAILABLE"
      | "ERR_INCIDENT_NOT_FOUND"
      | "ERR_PROPOSAL_NOT_FOUND"
      | "ERR_PROPOSAL_STALE"
      | "ERR_PROPOSAL_EXPIRED"
      | "ERR_PROPOSAL_BUSY"
      | "ERR_UNDO_REFUSED",
    message: string,
  ) {
    super(message);
    this.name = "RemediationError";
  }
}

const CLAIM_REFUSALS = {
  busy: ["ERR_PROPOSAL_BUSY", "that proposal is already running"],
  expired: ["ERR_PROPOSAL_EXPIRED", "that proposal expired; list the proposals again"],
  stale: ["ERR_PROPOSAL_STALE", "that proposal is no longer offered; list the proposals again"],
  missing: ["ERR_PROPOSAL_NOT_FOUND", "no proposal has that id"],
} as const;

/** The refusal for a claim that did not take (`claimProposal`'s `reason`). */
export function claimRefusal(reason: keyof typeof CLAIM_REFUSALS): RemediationError {
  const [code, message] = CLAIM_REFUSALS[reason];
  return new RemediationError(code, message);
}

/** Whether a re-derived draft is still the stored proposal: same tool, byte-identical input. */
export function proposalStillOffered(
  stored: ProposalRow,
  draft: { readonly toolId: string; readonly input: unknown } | undefined,
): boolean {
  return (
    draft !== undefined &&
    stored.tool_id === draft.toolId &&
    stored.input_json === JSON.stringify(draft.input)
  );
}

/** A dry run claims nothing, so it refuses a proposal that is running, expired or no longer `proposed`. */
export function assertDryRunnable(stored: ProposalRow, running: boolean, nowMs: number): void {
  if (running || stored.status === "executing") {
    throw new RemediationError("ERR_PROPOSAL_BUSY", "that proposal is already running");
  }
  const expired = new RemediationError(
    "ERR_PROPOSAL_EXPIRED",
    "that proposal expired; list the proposals again",
  );
  if (stored.status === "expired") throw expired;
  if (stored.status !== "proposed") {
    throw new RemediationError(
      "ERR_PROPOSAL_STALE",
      `that proposal is ${stored.status}; list the proposals again`,
    );
  }
  if (stored.expires_at_ms <= nowMs) throw expired;
}
