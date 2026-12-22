import type { ProposalDraft } from "./proposal-store.ts";
import type { Unavailable } from "./proposals.ts";

/**
 * The remediation service's result shapes, and the pure half of `incident.proposals { store: false }`
 * (owner ruling 2026-12-21): a listing that stores nothing. Moved out of `remediation.ts`, which keeps
 * everything that touches the connector write rows (D46(a)).
 */

/** A derived proposal that is not stored: what storing it would record, and nothing about its storage. */
export type DerivedProposalView = {
  readonly id: string;
  readonly kind: string;
  readonly toolId: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly confidence: number | null;
  readonly evidence: unknown;
};

export type ProposalsResultOf<V> = {
  readonly recordId: string;
  readonly version: number;
  readonly advisory: boolean;
  readonly proposals: readonly V[];
  readonly unavailable: readonly Unavailable[];
};

/** `incident.proposals { store: false }`: the stored proposals, and the derived ones not stored. */
export type ProposalsPreviewOf<V> = ProposalsResultOf<V> & {
  readonly derived: readonly DerivedProposalView[];
};

/** What a push carries of its record's top proposal (IC5b): labels and ids only, never the input. */
export type TopProposal = {
  readonly recordId: string;
  readonly id: string;
  readonly kind: string;
  readonly toolId: string;
  readonly reversibility: string;
  readonly reversibleIf?: string;
  readonly confidence: number | null;
  readonly expiresAtMs: number;
};

export type RemediateOutcome = {
  readonly proposalId: string;
  readonly actionId: string;
  readonly status: "executed" | "denied" | "failed";
  readonly reason?: string;
  /** The owner's approval did not come from a person (`--yes`, a script, an old client). */
  readonly nonHuman: boolean;
  readonly undoable: boolean;
};

export type UndoOutcome = {
  readonly actionId: string;
  readonly status: "undone" | "denied" | "failed";
  readonly reason?: string;
  readonly nonHuman: boolean;
};

/**
 * Splits a listing that stores nothing: the stored views as they are, except that a `proposed` one past
 * its expiry reads `expired` (as the next store would mark it; nothing is written), and each draft
 * whose id is not stored, in derivation order.
 */
export function splitPreview<
  V extends { readonly id: string; readonly status: string; readonly expiresAtMs: number },
>(
  stored: readonly V[],
  drafts: readonly ProposalDraft[],
  nowMs: number,
): { readonly proposals: readonly V[]; readonly derived: readonly DerivedProposalView[] } {
  const ids = new Set(stored.map((v) => v.id));
  return {
    proposals: stored.map((v) =>
      v.status === "proposed" && v.expiresAtMs <= nowMs ? { ...v, status: "expired" } : v,
    ),
    derived: drafts
      .filter((d) => !ids.has(d.id))
      .map(({ id, kind, toolId, input, confidence, evidence }) => ({
        id,
        kind,
        toolId,
        input,
        confidence,
        evidence,
      })),
  };
}
