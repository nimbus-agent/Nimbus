/**
 * The customer-data guard's HITL actions and the text the owner types to approve each (Phase 12 Wave 5,
 * slices 2 and 3). A leaf: `engine/executor.ts` reads it in its confirm phase, so it imports nothing.
 *
 * `guard.reveal` lets agents see one record's customer identifiers for a limited time (I67).
 * `guard.allow` lets the next commit of one repository past the pre-commit check, for 10 minutes. A plain
 * yes is not enough: the owner types the text below, compared exactly by the executor (static D41).
 */
export const GUARD_CONFIRM_TEXT = {
  "guard.reveal": "reveal to agents",
  "guard.allow": "allow this commit",
} as const;

export type GuardActionType = keyof typeof GUARD_CONFIRM_TEXT;

/**
 * How the owner's approval of a guard action ended (`guard-actions.ts` `runGuardApproval`): only
 * `approved` may change anything; `not_a_person` is an approval that did not come from a person.
 */
export type GuardApprovalOutcome = "approved" | "declined" | "no_answer" | "not_a_person";

function isGuardActionType(type: string): type is GuardActionType {
  return Object.hasOwn(GUARD_CONFIRM_TEXT, type);
}

/** The typed confirmation a guard action needs, or `undefined` for any other type. */
export function guardConfirmPlan(type: string): { kind: "text"; text: string } | undefined {
  return isGuardActionType(type) ? { kind: "text", text: GUARD_CONFIRM_TEXT[type] } : undefined;
}
