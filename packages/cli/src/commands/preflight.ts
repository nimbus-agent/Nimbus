import { gatewayNotRunningMessage } from "../lib/gateway-not-running.ts";
import { readGatewayState } from "../lib/gateway-process.ts";
import { ProvingIpcClient } from "../lib/ipc-proof/proving-ipc-client.ts";
import { PREFLIGHT_BRIEF_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { sayNotWaiting } from "../lib/say-not-waiting.ts";
import { getCliBasePaths } from "../paths.ts";
import { isPreflightBrief, type PreflightBrief } from "../types/agents.ts";
import { flagValue, runAgentBriefCli } from "./_agent-brief-cli.ts";

export type PreflightCliArgs =
  | { mode: "run"; ref: string; namespace: string; strict: boolean; json: boolean }
  | { mode: "respond"; requestId: string; approved: boolean };

function parseAnswer(verb: "approve" | "deny", requestId: string | undefined): PreflightCliArgs {
  if (requestId === undefined || requestId === "" || requestId.startsWith("--")) {
    throw new Error(`Usage: nimbus preflight ${verb} <request-id>`);
  }
  return { mode: "respond", requestId, approved: verb === "approve" };
}

export function parsePreflightArgs(args: string[]): PreflightCliArgs {
  const verb = args[0];
  if (verb === "approve" || verb === "deny") return parseAnswer(verb, args[1]);
  const positional: string[] = [];
  let namespace = "";
  let strict = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") json = true;
    else if (a === "--strict") strict = true;
    else if (a === "--namespace") {
      namespace = flagValue(args, i, "--namespace");
      i += 1;
    } else if (a !== undefined && !a.startsWith("--")) positional.push(a);
  }
  const ref = positional.join(" ").trim();
  if (ref.length === 0) {
    throw new Error("Usage: nimbus preflight <ref> --namespace <ns> [--strict] [--json]");
  }
  if (namespace.length === 0) throw new Error("nimbus preflight requires --namespace <ns>");
  return { mode: "run", ref, namespace, strict, json };
}

/** The owner's answer to a colleague's preflight request (I24: a yes runs the command of nimbus.toml). */
async function respond(requestId: string, approved: boolean): Promise<void> {
  const paths = getCliBasePaths();
  const state = await readGatewayState(paths);
  if (state === undefined) {
    process.stderr.write(`${gatewayNotRunningMessage(paths.demo === true)}\n`);
    process.exit(1);
  }
  const client = new ProvingIpcClient(state.socketPath);
  try {
    await client.connect();
    const out = await client.call<{ matched: boolean }>("federation.preflightRespond", {
      requestId,
      approved,
    });
    if (out.matched) process.stdout.write(`${approved ? "approved" : "denied"} ${requestId}\n`);
    else sayNotWaiting(requestId);
  } finally {
    await client.disconnect();
  }
}

export async function runPreflightCli(args: string[]): Promise<void> {
  const parsed = parsePreflightArgs(args);
  if (parsed.mode === "respond") {
    await respond(parsed.requestId, parsed.approved);
    return;
  }
  await runAgentBriefCli<PreflightBrief>({
    kind: "preflight",
    guard: isPreflightBrief,
    json: parsed.json,
    // Downstream owners approve first and their command runs then, so this waits for minutes.
    timeoutMs: PREFLIGHT_BRIEF_TIMEOUT_MS,
    params: { ref: parsed.ref, namespace: parsed.namespace },
    // Exit-code contract (§4.5): non-zero if any downstream's tests failed; with --strict also fail
    // on incomplete coverage (declined or unanswered / not-configured / unreachable).
    // process.exitCode (not exit) so stdout flushes first.
    onResult: (f) => {
      if (f.anyFailed || (parsed.strict && f.anyIncomplete)) process.exitCode = 1;
    },
  });
}
