/** The fixed texts the prepare step refuses with, and the error that carries one. */

import type { CfnOrphan } from "../iac-orphan.ts";

/** The audit reason `gate()` records when it refuses a prepare type that would need approval. */
export const PREPARE_HITL_REFUSAL = "policy requires approval";

/** Every reason the step can refuse a write: fixed text, never an error message or a value. */
export const PREPARE_REFUSALS = Object.freeze({
  callerBound: "prepare: the request carries a field only the gateway may set",
  notObject: "prepare: the input is not an object",
  inputTooLarge: "prepare: the input is too large",
  toolNotAllowed: "prepare: the row names a tool that is not a declared prepare tool",
  toolUnavailable: "prepare: the prepare tool is unavailable",
  argsFailed: "prepare: the input cannot name a target",
  refused: "prepare: the gate refused the prepare read",
  timeout: "prepare: the prepare read timed out",
  failed: "prepare: the prepare read failed",
  replyTooLarge: "prepare: the prepare reply is too large",
  unbound: "prepare: the prepare reply does not carry a required value",
  unshowable: "prepare: the prepare reply cannot be shown",
  diffTooLarge: "prepare: the change is too large to show in full",
  nothingToCommit: "prepare: the change would change nothing",
  nothingToApply: "prepare: the plan would change nothing",
  notRefreshOnly: "prepare: the plan changes infrastructure, so it cannot be accepted as drift",
  settleFailed: "prepare: the plan could not be fixed and shown",
  capabilityMissing: "prepare: this connection cannot fix and show the plan",
});

/** Thrown by {@link runPrepareStep}; `gate()` records it as a rejection with this fixed reason. */
export class PrepareRefusedError extends Error {
  override readonly name = "PrepareRefusedError";
  readonly reason: string;
  /**
   * A CloudFormation change set the prepare child created before this refusal, derived and validated
   * by the gateway from the reply (`deriveCfnOrphan`); the executor discards it. Absent whenever the
   * gateway cannot prove one exists.
   */
  orphan?: CfnOrphan | undefined;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}
