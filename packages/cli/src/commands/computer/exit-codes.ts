/** `nimbus computer`'s exit codes and how a gateway outcome or close reason maps onto them. */

import { OWNER_NOT_APPROVED_EXIT, OWNER_REFUSED_EXIT } from "../../lib/owner-terminal.ts";

/**
 * Distinct exit codes for the outcomes a wrapper script needs to tell apart, mirroring `exec.ts`'s
 * `EXEC_EXIT_CODES` reasoning.
 *
 * `refused` shares the value `2` with `EXEC_EXIT_CODES.refused` and every other owner-approval
 * command (OR-P2-NOTTY): "this command did not run the thing it was asked to run at all" (a bad
 * argument, no interactive terminal, a session refused before consent, a transport failure). It was
 * 127, the shell's "command not found", which misleads a script.
 *
 * `deniedByOwner` covers `OpenSessionResult.status === "denied"` — the owner declined the session
 * envelope itself — and `noAnswer` the same code for `status === "no_answer"`, a prompt nobody
 * answered in time. They are told apart by the stderr line and the audit row, never by the code. This command no longer drives individual actions (see `runComputerBrowser`'s doc
 * comment for why), so a per-action `denied_by_owner`/`refused_out_of_envelope` outcome is not
 * something this command can ever observe directly; only the envelope-level denial is reachable here.
 *
 * `terminatedBudget`/`terminatedWallClock` are reachable via `computer.sessionStatus.closeReason`
 * while this command WATCHES an open session that something else is actuating — that something
 * being `cu-tools.ts`'s model-callable browser tools, which drive `runAction` in-process inside
 * the gateway, never over this RPC.
 */
export const CU_EXIT_CODES = {
  deniedByOwner: OWNER_NOT_APPROVED_EXIT,
  noAnswer: OWNER_NOT_APPROVED_EXIT,
  terminatedBudget: 112,
  terminatedWallClock: 113,
  refused: OWNER_REFUSED_EXIT,
  /**
   * `128 + SIGINT(2)`, the POSIX convention a shell reports for a Ctrl-C'd child. Deliberately the
   * conventional number rather than another value in the 11x block: a wrapper script asking
   * "was this interrupted?" already knows to test for 130, and inventing a Nimbus-specific code for
   * a signal every other program reports the same way would be a gratuitous difference.
   */
  interrupted: 130,
} as const;

/**
 * Map a `RunActionOutput.outcome` / `cu_session.close_reason` value (a `CuOutcome` string, but
 * received over IPC as `unknown` in practice) to a process exit code. Pure and total, so it is
 * testable without a gateway.
 *
 * Only the outcomes this command can actually observe get a dedicated code; every other value —
 * including ones this command has never heard of — is `refused`, fail-closed. `"actuated"` is the sole
 * success value distinct from a clean session close (see {@link exitCodeForCloseReason}).
 */
export function cuOutcomeExitCode(outcome: string): number {
  switch (outcome) {
    case "actuated":
      return 0;
    case "denied_by_owner":
      return CU_EXIT_CODES.deniedByOwner;
    case "no_answer":
      return CU_EXIT_CODES.noAnswer;
    case "terminated_budget":
      return CU_EXIT_CODES.terminatedBudget;
    case "terminated_wall_clock":
      return CU_EXIT_CODES.terminatedWallClock;
    default:
      // refused_before_consent / refused_out_of_envelope / failed_after_approval /
      // terminated_target_lost / terminated_policy / anything this command has never heard of:
      // fail-closed.
      return CU_EXIT_CODES.refused;
  }
}

/**
 * Map a closed session's `closeReason` to an exit code. A `null` reason or the owner's own
 * explicit `nimbus computer close` (`"owner"`) is a CLEAN shutdown, not a failure, so both map to
 * 0 — `cuOutcomeExitCode` would wrongly fail-close on `"owner"`, since that string is not one of
 * the outcomes it recognises.
 */
export function exitCodeForCloseReason(closeReason: string | null): number {
  if (closeReason === null || closeReason === "owner") return 0;
  return cuOutcomeExitCode(closeReason);
}
