/**
 * The ONE bound on how long a prompt that a person must answer waits for that answer (OR-P2-NOTTY,
 * 2026-11-29). Every owner-approval broker and coordinator uses it: the generic `consent.request`
 * channel (`ipc/consent.ts`), the code-execution broker (`platform/assemble.ts`), the computer-use
 * brokers (`platform/assemble/computer-use-boot.ts`) and the toolgen gates. Two minutes is long enough to read a code body or an extension's
 * permissions, and short enough that a prompt nobody can see does not pin a gateway request.
 *
 * Federation consent (a PEER's request, answered by the local owner) keeps its own configurable
 * `[federation_automation] consent_timeout_seconds`: it is not a prompt the CLI raised.
 */
export const OWNER_PROMPT_TIMEOUT_MS = 120_000;

/**
 * How an owner prompt ended, for the gates that must tell a "No" from silence. `no_answer` is a
 * prompt that was shown (or broadcast) and timed out or lost its connection; it is audited as
 * `no_answer`, never as `denied_by_owner`. Still a refusal: nothing runs on either.
 */
export type ApprovalVerdict = "approved" | "denied" | "no_answer";

/** The reason recorded (and printed) for a prompt nobody answered. */
export const NO_ANSWER_REASON = "no answer (the prompt timed out)";

/** A gate's `requestApproval` answer (a plain boolean from an older seam, or a verdict) as a verdict. */
export function normalizeVerdict(answer: boolean | ApprovalVerdict): ApprovalVerdict {
  if (answer === true) return "approved";
  return answer === false ? "denied" : answer;
}
