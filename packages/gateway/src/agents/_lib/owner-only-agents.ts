/**
 * The briefs served only to the owner's own CLI and desktop app. What each one names must not leave
 * the machine, so this one list keeps them off HTTP, ChatOps, MCP and the LAN, delivers the brief to the
 * calling session alone, and allows no remote model to write any of it. The handler of each also
 * refuses every other kind of caller, before it does any work.
 */
export const OWNER_ONLY_AGENT_METHODS = [
  // A ranked map of the owner's exploitable weaknesses.
  "agents.security",
  // The same, for cloud accounts, clusters and the code that builds them.
  "agents.posture",
  // The sign-ins of colleagues (I73).
  "agents.securityIncident",
  // What is shipped unsigned, and the names of private packages (I70).
  "agents.supplyChain",
  // What each role in the owner's AWS accounts may do (I72).
  "agents.accessReview",
  // The owner's dependencies and the files that import them. It also searches GitHub with the owner's token
  // (I66), and no network caller may spend that quota.
  "agents.depsUpdate",
] as const;
