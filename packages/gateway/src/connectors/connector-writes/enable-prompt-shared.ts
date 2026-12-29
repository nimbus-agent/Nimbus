/** What the enable prompts of both kinds of server share. */

/** The state of one row in the agent door's prompt (Phase 28 AD3a-1). */
export const AGENT_STATE_TEXT: Readonly<Record<string, string>> = {
  already_approved: "already approved",
  will_be_approved: "will be approved",
  reapproved_changed: "re-approved (definition changed)",
};

export const SHA12 = /^[0-9a-f]{12}$/;
