import { runAgentCli } from "../lib/agent-cli-dispatcher.ts";
import { parseDurationToMs } from "../lib/parse-duration.ts";

export const INCIDENT_SECURITY_USAGE =
  "       nimbus incident security <id> [--since <1h..90d>] [--json]";

/** Local structural stand-in for the gateway's `SecurityIncidentBrief`; `--json` prints the object verbatim. */
export type SecurityIncidentBriefLike = {
  kind: "security_incident";
  incident: { ref: string };
  gaps: { category: string; detail: string }[];
};

export function isSecurityIncidentBriefLike(v: unknown): v is SecurityIncidentBriefLike {
  if (v === null || typeof v !== "object") return false;
  const b = v as Record<string, unknown>;
  const incident = b["incident"] as { ref?: unknown } | null | undefined;
  return (
    b["kind"] === "security_incident" &&
    typeof incident?.ref === "string" &&
    Array.isArray(b["gaps"])
  );
}

export type IncidentSecurityArgs = {
  readonly json: boolean;
  /** The `agents.securityIncident` params. */
  readonly params: { id: string; sinceMs?: number };
};

const refused = (why: string): Error => new Error(`${why}\nUsage:\n${INCIDENT_SECURITY_USAGE}`);

/** Strict: an unknown flag, a missing id or a second one is refused with the usage text. */
export function parseIncidentSecurityArgs(args: readonly string[]): IncidentSecurityArgs {
  let json = false;
  let sinceMs: number | undefined;
  const ids: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--json") json = true;
    else if (a === "--since") {
      i += 1;
      const value = args[i];
      if (value === undefined) throw refused("--since needs a value");
      sinceMs = parseDurationToMs(value);
    } else if (a.startsWith("-")) throw refused(`Unknown flag: ${a}`);
    else ids.push(a);
  }
  const [id, extra] = ids;
  if (id === undefined || id.trim() === "") throw refused("An incident id is required");
  if (extra !== undefined) throw refused(`Unexpected argument: ${extra}`);
  return { json, params: { id, ...(sinceMs === undefined ? {} : { sinceMs }) } };
}

export async function runIncidentSecurityCommand(args: readonly string[]): Promise<void> {
  const { json, params } = parseIncidentSecurityArgs(args);
  await runAgentCli({
    agentName: "securityIncident",
    ipcMethod: "agents.securityIncident",
    callParams: params,
    guard: isSecurityIncidentBriefLike,
    json,
    // `agents.securityIncident` serves only a `cli`/`ui` connection, so the brief connection declares itself first.
    declareCli: true,
  });
}
