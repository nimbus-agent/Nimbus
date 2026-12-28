// The fixed texts and classes the agent door answers with, and the most types it advertises.

export const ACCEPTED_TYPES_MAX = 200; // the most types `capture.status` advertises

/** The fixed texts of a refused definition check; none echoes a stored or listed value. */
export const DEFINITION_REFUSALS = Object.freeze({
  suspended:
    "this write's definition changed since the owner approved it for agents; it stays refused until the owner approves it again by name",
  changing: "this write's approval changed while it was being checked; try again",
  unlisted: "the connector for this write could not be listed now",
  notListed: "the connector does not list this write now",
  drifted: "the connector's schema for this write no longer matches what the owner was shown",
  support: "the connector does not list what this write needs to show the owner its current state",
  notApproved: "this write is not approved for agents",
  notRegistered: "this user MCP server is not registered",
  earlierRegistration:
    "this proposal was made before the server was registered again; ask the agent to propose it again",
  registrationChanged:
    "the server was registered again while you were deciding; ask the agent to propose it again",
  reapproved: "the approval changed while you were deciding; approve the proposal again",
  noLongerAllowed: "policy or the owner's grants no longer allow agents this call",
  writeUnknown: "what this server's code may write could not be read",
});

/**
 * The fixed text of a type `capture.describe` cannot say anything about. It is the same for every
 * denial class and for an unknown type, so a describe reveals nothing a submit does not (it names no
 * `agent_*` class: a refused proposal does, once, on the audited and shared window).
 */
export const DESCRIBE_NOT_PROPOSABLE_REASON = "cannot be proposed now";

/** The fixed text of a type whose check threw: no error text, no stack, nothing internal. */
export const DESCRIBE_UNCHECKED_REASON = "could not be checked now";

/** The class of a `denied` verdict, one fixed string per condition (R-9: it says which one failed). */
export const AGENT_DENIED_CLASSES = Object.freeze({
  userMcpNotRegistered: "user_mcp_not_registered",
  neverOffered: "agent_never_offered",
  notOfferable: "agent_not_offerable",
  policy: "agent_policy",
  notEnabled: "agent_not_enabled",
  wave: "agent_wave",
  notApproved: "agent_not_approved",
  noScope: "agent_no_scope",
  unroutable: "agent_unroutable",
});
