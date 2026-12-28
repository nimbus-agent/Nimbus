/** What `nimbus run <file>` and `nimbus workflow run` send, and the check `--no-ttv` makes first. */

import type { IPCClient } from "../ipc-client/index.ts";

export function workflowRunPayload(
  name: string,
  dryRun: boolean,
  agent: string | undefined,
): Record<string, unknown> {
  const runPayload: Record<string, unknown> = {
    name,
    stream: dryRun === false,
    dryRun,
  };
  if (agent !== undefined && agent !== "") {
    runPayload["agent"] = agent;
  }
  return runPayload;
}

/** Dry-runs the workflow and refuses one with a step that may ask for approval. */
export async function refuseStepsNeedingApproval(
  client: IPCClient,
  name: string,
  agent: string | undefined,
): Promise<void> {
  const preview = await client.call("workflow.run", workflowRunPayload(name, true, agent));
  const rec = preview as { stepResults?: Array<{ hitlActions?: readonly string[] }> };
  const flagged = (rec.stepResults ?? []).filter((s) => (s.hitlActions?.length ?? 0) > 0);
  if (flagged.length > 0) {
    throw new Error(
      "Workflow steps may require human approval (HITL). Omit --no-ttv to run, or use --dry-run to inspect hitlActions.",
    );
  }
}
