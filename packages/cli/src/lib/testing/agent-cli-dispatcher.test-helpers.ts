// The mocks have to be in place before the command module below is loaded.
import "../../../test/helpers/cli-mocks.ts";

const mod = await import("../agent-cli-dispatcher.ts");
export const { agentBriefClientOrExit, fetchAgentBrief, runAgentCli } = mod;

export function isAnyBrief(x: unknown): x is { gaps: readonly { category: string }[] } {
  return typeof x === "object" && x !== null && Array.isArray((x as { gaps?: unknown }).gaps);
}
