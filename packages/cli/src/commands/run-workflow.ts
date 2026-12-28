import type { IPCClient } from "../ipc-client/index.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { hasFlag, shiftFlag } from "../lib/flag-parsing.ts";
import { gatewayNotRunningMessage } from "../lib/gateway-not-running.ts";
import { readGatewayState } from "../lib/gateway-process.ts";
import { registerInteractiveCliIpcHandlers } from "../lib/interactive-ipc-handlers.ts";
import { createIpcClient, INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { parseWorkflowFileContent, readWorkflowFile } from "../lib/workflow-parse.ts";
import { getCliBasePaths } from "../paths.ts";
import { runDidNotFinish } from "./workflow-format.ts";
import { refuseStepsNeedingApproval, workflowRunPayload } from "./workflow-run-request.ts";

export type RunWorkflowOptions = {
  readonly dryRun: boolean;
  readonly noTtv: boolean;
  readonly agent: string | undefined;
};

function parseRunFlags(args: string[]): RunWorkflowOptions {
  const tail = args.slice();
  const dryRun = hasFlag(tail, "--dry-run");
  const noTtv = hasFlag(tail, "--no-ttv");
  const agentArg = shiftFlag(tail, "--agent");
  let agent: string | undefined;
  if (agentArg !== undefined && agentArg !== "") {
    agent = agentArg;
  }
  return { dryRun, noTtv, agent };
}

export async function runWorkflowFromFileWithClient(
  client: IPCClient,
  file: string,
  opts: RunWorkflowOptions,
): Promise<void> {
  const content = readWorkflowFile(file);
  const parsed = parseWorkflowFileContent(content, file);

  registerInteractiveCliIpcHandlers(client);

  // First frame: this run is the owner's CLI, so its write steps carry the owner's provenance
  // (best-effort; see `declareCliClientKind`).
  await declareCliClientKind(client);

  const savePayload: Record<string, unknown> = {
    name: parsed.name,
    stepsJson: parsed.stepsJson,
  };
  if (parsed.description !== null) {
    savePayload["description"] = parsed.description;
  }
  await client.call("workflow.save", savePayload);

  if (opts.noTtv && !opts.dryRun) {
    await refuseStepsNeedingApproval(client, parsed.name, opts.agent);
  }

  const out = await client.call(
    "workflow.run",
    workflowRunPayload(parsed.name, opts.dryRun, opts.agent),
  );
  console.log(`\n${JSON.stringify(out, undefined, 2)}`);
  // As `nimbus workflow run`: a script must not take a run that did not finish for a success.
  if (runDidNotFinish(out)) process.exitCode = 1;
}

export async function runWorkflowFromFile(args: string[]): Promise<void> {
  const file = args[0]?.trim() ?? "";
  if (file === "") {
    throw new Error(
      "Usage: nimbus run <workflow.json|yaml> [--dry-run] [--no-ttv] [--agent nimbus|devops|research]",
    );
  }
  const opts = parseRunFlags(args.slice(1));

  const paths = getCliBasePaths();
  const state = await readGatewayState(paths);
  if (state === undefined) {
    throw new Error(gatewayNotRunningMessage(paths.demo === true));
  }

  // `workflow.run` is awaited by the Gateway for the whole run, and a HITL step is
  // answered at a prompt that runs inside that pending call.
  const client = createIpcClient(state.socketPath, INTERACTIVE_RPC_TIMEOUT_MS);
  await client.connect();
  try {
    await runWorkflowFromFileWithClient(client, file, opts);
  } finally {
    await client.disconnect();
  }
}
