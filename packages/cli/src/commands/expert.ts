import { runAgentCli } from "../lib/agent-cli-dispatcher.ts";
import { isExpertBrief } from "../types/agents.ts";

export type ExpertCliArgs = {
  topicOrFile: string;
  json: boolean;
  limit?: number;
};

export function parseExpertArgs(args: string[]): ExpertCliArgs {
  const positional: string[] = [];
  let json = false;
  let limit: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") {
      json = true;
      continue;
    }
    if (a === "--limit") {
      const n = Number(args[i + 1]);
      if (!Number.isInteger(n) || n < 1 || n > 25) {
        throw new Error("--limit must be an integer in 1..25");
      }
      limit = n;
      i += 1;
      continue;
    }
    if (a !== undefined && !a.startsWith("--")) positional.push(a);
  }
  const topicOrFile = positional.join(" ").trim();
  if (topicOrFile.length === 0) {
    throw new Error('Usage: nimbus expert "<topic-or-file>" [--json] [--limit <N>]');
  }
  const out: ExpertCliArgs = { topicOrFile, json };
  if (limit !== undefined) out.limit = limit;
  return out;
}

export async function runExpertCli(args: string[]): Promise<void> {
  const parsed = parseExpertArgs(args);

  const callParams: { topicOrFile: string; limit?: number } = { topicOrFile: parsed.topicOrFile };
  if (parsed.limit !== undefined) callParams.limit = parsed.limit;

  await runAgentCli({
    agentName: "expert",
    callParams,
    guard: isExpertBrief,
    json: parsed.json,
  });
}
