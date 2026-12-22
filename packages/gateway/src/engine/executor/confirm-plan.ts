import { GUARD_MAIL_CONFIRM_TEXT, type GuardMailVerdict } from "../../guard/mail-escalation.ts";

/**
 * The confirm phase's verdict for one HITL action: no type-to-confirm (`none`), the text the owner
 * must type (`text`), or a refusal before anyone is asked (`refuse`).
 */
export type ConfirmPlan =
  | { readonly kind: "none" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "refuse"; readonly reason: string };

export const NO_CONFIRM: ConfirmPlan = Object.freeze({ kind: "none" });

/** A mail that sends customer data to someone else, or was not checked, is typed for; a text or refusal the row already asked for stays. */
export function withGuardMailConfirm(plan: ConfirmPlan, guardMail: GuardMailVerdict): ConfirmPlan {
  return plan.kind === "none" && guardMail.escalate
    ? { kind: "text", text: GUARD_MAIL_CONFIRM_TEXT }
    : plan;
}
