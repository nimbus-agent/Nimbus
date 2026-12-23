import { runAgentCli } from "../lib/agent-cli-dispatcher.ts";

/** Local structural stand-in for the gateway's `SupplyChainBrief`; `--json` prints the object verbatim. */
export type SupplyChainBriefLike = {
  kind: "supply_chain";
  parts: unknown[];
  gaps: { category: string; detail: string }[];
};

export function isSupplyChainBriefLike(v: unknown): v is SupplyChainBriefLike {
  if (v === null || typeof v !== "object") return false;
  const b = v as Record<string, unknown>;
  return b["kind"] === "supply_chain" && Array.isArray(b["parts"]) && Array.isArray(b["gaps"]);
}

export const SUPPLY_CHAIN_USAGE = [
  "Usage: nimbus supply-chain <target> [--json]",
  "  <target>   a repository listed in [supply_chain] repos (owner/name), a service that has one,",
  "             or a file of the latest release, by name or sha256:<digest>",
  "  --json     print structured findings instead of the brief",
].join("\n");

export type SupplyChainArgs = { readonly target: string; readonly json: boolean };

/** Strict: an unknown flag, no target or a second one is refused with the usage text. */
export function parseSupplyChainArgs(args: readonly string[]): SupplyChainArgs {
  if (args.includes("--help") || args.includes("-h")) throw new Error(SUPPLY_CHAIN_USAGE);
  const flag = args.find((a) => a.startsWith("-") && a !== "--json");
  if (flag !== undefined) throw new Error(`Unknown flag: ${flag}\n${SUPPLY_CHAIN_USAGE}`);
  const [target, extra] = args.filter((a) => a !== "--json");
  if (target === undefined || target.trim() === "") throw new Error(SUPPLY_CHAIN_USAGE);
  if (extra !== undefined) throw new Error(`Unexpected argument: ${extra}\n${SUPPLY_CHAIN_USAGE}`);
  return { target, json: args.includes("--json") };
}

export async function runSupplyChainCli(args: readonly string[]): Promise<void> {
  const { target, json } = parseSupplyChainArgs(args);
  await runAgentCli({
    agentName: "supplyChain",
    ipcMethod: "agents.supplyChain",
    callParams: { target },
    guard: isSupplyChainBriefLike,
    json,
    // `agents.supplyChain` serves only a `cli`/`ui` connection, so the brief connection declares itself first.
    declareCli: true,
  });
}
