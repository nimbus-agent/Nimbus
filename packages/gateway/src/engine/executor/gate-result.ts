// The gate's verdict type and how an approval outcome reads as one (moved verbatim out of
// `executor.ts`; the facade re-exports both).
import type { ApprovalOutcome } from "../types.ts";

export type HitlStatus = "approved" | "rejected" | "not_required" | "standing_approved";

/**
 * How an {@link ApprovalOutcome} reads as a gate verdict: the audit status, and for a rejection the
 * reason the caller gets back. A pure map, so every kind is unit-tested (Phase 10 SA1).
 */
export function gateResultOf(outcome: ApprovalOutcome): { status: HitlStatus; reason?: string } {
  switch (outcome.kind) {
    case "approved":
      return { status: "approved" };
    case "rejected":
      return { status: "rejected", reason: outcome.reason };
    case "standing_approved":
      return { status: "standing_approved" };
  }
}
