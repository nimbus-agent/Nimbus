import { runAgentCli } from "../lib/agent-cli-dispatcher.ts";

/** Local structural stand-in for the gateway's `PostureBrief`; `--json` prints the object verbatim. */
export type PostureBriefLike = {
  kind: "posture";
  top: unknown[];
  gaps: { category: string; detail: string }[];
};

export function isPostureBriefLike(v: unknown): v is PostureBriefLike {
  if (v === null || typeof v !== "object") return false;
  const b = v as Record<string, unknown>;
  return b["kind"] === "posture" && Array.isArray(b["top"]) && Array.isArray(b["gaps"]);
}

export const POSTURE_USAGE = [
  "Usage: nimbus posture [<target>] [--severity <level>] [--limit <n>] [--json]",
  "  <target>             a [posture.target.<id>] of nimbus.toml, else a cloud account id or name,",
  "                       else the connected cluster's context (default: everything indexed)",
  "  --severity <level>   critical | high | medium | low | info (default: info)",
  "  --limit <n>          risks in the ranked list, 1..100 (default: 20)",
  "  --json               print structured findings instead of the brief",
].join("\n");

const SEVERITIES = ["critical", "high", "medium", "low", "info"];
const MAX_LIMIT = 100;

export type PostureArgs = {
  readonly json: boolean;
  /** The `agents.posture` params. */
  readonly params: { target?: string; minSeverity?: string; limit?: number };
};

function limitOf(raw: string): number {
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < 1 || n > MAX_LIMIT) {
    throw new Error(`--limit must be an integer 1..${String(MAX_LIMIT)} (got ${raw})`);
  }
  return n;
}

/** Strict: an unknown flag or a second positional is refused with the usage text. */
export function parsePostureArgs(args: readonly string[]): PostureArgs {
  const params: PostureArgs["params"] = {};
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--json") {
      json = true;
    } else if (a === "--severity" || a === "--limit") {
      i += 1;
      const v = args[i];
      if (v === undefined || v.startsWith("--")) {
        throw new Error(`${a} needs a value\n${POSTURE_USAGE}`);
      }
      if (a === "--limit") params.limit = limitOf(v);
      else if (SEVERITIES.includes(v)) params.minSeverity = v;
      else throw new Error(`--severity must be one of ${SEVERITIES.join(", ")} (got ${v})`);
    } else if (a.startsWith("-")) {
      const help = a === "--help" || a === "-h";
      throw new Error(help ? POSTURE_USAGE : `Unknown flag: ${a}\n${POSTURE_USAGE}`);
    } else if (params.target === undefined) {
      params.target = a;
    } else {
      throw new Error(`Unexpected argument: ${a}\n${POSTURE_USAGE}`);
    }
  }
  return { json, params };
}

export async function runPostureCli(args: readonly string[]): Promise<void> {
  const { json, params } = parsePostureArgs(args);
  await runAgentCli({
    agentName: "posture",
    ipcMethod: "agents.posture",
    callParams: params,
    guard: isPostureBriefLike,
    json,
    // `agents.posture` serves only a `cli`/`ui` connection, so the brief connection declares itself first.
    declareCli: true,
  });
}
