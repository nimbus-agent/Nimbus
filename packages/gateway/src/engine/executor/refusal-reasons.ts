/** The fixed reasons a gate run is refused with, before or instead of an approval. */

/** The reason when the acting channel has no way to collect a typed confirmation (Wave 4). */
export const CONFIRM_UNSUPPORTED_REASON =
  "This channel cannot collect the typed confirmation this action requires.";

/** The preflight found a bound IaC row with no typed confirm target (it can only be approved by typing). */
export const PREFLIGHT_NO_CONFIRM_REASON = "preflight: the write has no typed confirmation";

/** The preflight capability threw: the write is refused, not skipped (fail closed). */
export const PREFLIGHT_FAILED_REASON = "preflight: the approved-directory check failed";

/** A gate run in a discard scope was handed an action that is not that scope's own discard (D43). */
export const DISCARD_MISMATCH_REASON =
  "The action is not the discard of the change set this run created.";

/** The reason when a payload `mcpToolId` names a connector write that belongs to another action type. */
export const TOOL_TYPE_MISMATCH_REASON =
  "The action names a connector write tool that belongs to another action type.";

/** The reason when a bound write reaches the public `gate()`: only `execute()` can bind it. */
export const BOUND_VIA_GATE_REASON = "A bound write runs only through the executor's execute().";

/** The reason when a bound row's action type does not require the owner's approval. */
export const BOUND_NOT_HITL_REASON = "A bound write requires the owner's approval.";

/** The reason when an action of a bound type names another tool than the bound row's own. */
export const BOUND_ROW_MISMATCH_REASON = "The action names another tool than the bound write.";

/** The reason when a prepare action type reaches a gate that is not the prepare step's own. */
export const PREPARE_OUTSIDE_STEP_REASON =
  "A prepare read runs only inside a bound write's prepare step.";

/** The reason when the typed text did not equal the confirm text. */
export const CONFIRM_MISMATCH_REASON = "The typed confirmation did not match.";
