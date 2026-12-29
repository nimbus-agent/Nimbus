import { gatewayNotRunningMessage } from "../lib/gateway-not-running.ts";
import { readGatewayState } from "../lib/gateway-process.ts";
import { ProvingIpcClient } from "../lib/ipc-proof/proving-ipc-client.ts";
import { PREFLIGHT_BRIEF_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { getCliBasePaths } from "../paths.ts";
import { isPreflightBrief, type PreflightBrief } from "../types/agents.ts";
import { flagValue, runAgentBriefCli } from "./_agent-brief-cli.ts";

export type PreflightCliArgs =
  | { mode: "run"; ref: string; namespace: string; strict: boolean; json: boolean }
  | { mode: "approve"; requestId: string };

export function parsePreflightArgs(args: string[]): PreflightCliArgs {
  if (args[0] === "approve") {
    const requestId = args[1];
    if (typeof requestId !== "string" || requestId.length === 0 || requestId.startsWith("--")) {
      throw new Error("Usage: nimbus preflight approve <request-id>");
    }
    return { mode: "approve", requestId };
  }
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

async function approve(requestId: string): Promise<void> {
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
      approved: true,
    });
    process.stdout.write(out.matched ? "approved\n" : "no pending request with that id\n");
  } finally {
    await client.disconnect();
  }
}

export async function runPreflightCli(args: string[]): Promise<void> {
  const parsed = parsePreflightArgs(args);
  if (parsed.mode === "approve") {
    await approve(parsed.requestId);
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
