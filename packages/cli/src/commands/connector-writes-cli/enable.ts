/** `writes enable`: the owner's opt-in for the model door and the agent door (I53, I58). */

import { isRecord } from "../../lib/json-object.ts";
import { stripControl } from "../captures-format.ts";
import { parseEnableArgs, USER_MCP_ID, type WaveFlag } from "../connector-writes-enable-args.ts";
import type { ConnectorWritesDeps } from "./deps.ts";
import { reportError } from "./refusals.ts";
import { ENABLE_USAGE, usage } from "./usage.ts";
import { runUserMcpEnable } from "./user-mcp.ts";

export async function runEnable(d: ConnectorWritesDeps, tail: string[]): Promise<void> {
  const parsed = parseEnableArgs(tail);
  if (!parsed.ok) {
    usage(d, ENABLE_USAGE);
    if (parsed.note !== undefined) d.error(parsed.note);
    return;
  }
  const { service, wave, iac, grants, agent, model, approve } = parsed.value;
  if ((agent || model) && USER_MCP_ID.test(service)) {
    await runUserMcpEnable(d, service, approve, agent ? "agent" : "model");
    return;
  }
  if (agent) {
    await runAgentEnable(d, service, wave, approve);
    return;
  }
  try {
    const res = await d.call("connector.writesEnable", {
      service,
      ...(wave === undefined ? {} : { wave }),
      ...(service === "iac" ? iac : {}),
      ...(service === "kubernetes" ? { k8sGrants: grants } : {}),
    });
    const r = isRecord(res) ? res : {};
    d.log(
      `Model writes enabled for ${service} up to wave ${String(r["maxWave"])} (${String(r["writes"])} writes). Each call will still ask you.`,
    );
  } catch (e) {
    reportError(d, e);
  }
}

/** `enable <service> --door agent`: the person-only approval; prints what was recorded. */
async function runAgentEnable(
  d: ConnectorWritesDeps,
  service: string,
  wave: WaveFlag,
  approve: string[],
): Promise<void> {
  try {
    const res = await d.call(
      "connector.writesEnable",
      {
        service,
        door: "agent",
        ...(wave === undefined ? {} : { wave }),
        ...(approve.length === 0 ? {} : { approve }),
      },
      { agentDoor: true },
    );
    const r = isRecord(res) ? res : {};
    const writes = (Array.isArray(r["writes"]) ? r["writes"] : []) as Array<{
      toolId?: unknown;
      sha12?: unknown;
    }>;
    d.log(
      `Approved: ${String(r["approved"])} writes approved for outside agents on ${service} (shared wave ${String(r["maxWave"])}).`,
    );
    for (const w of writes)
      d.log(`  ${stripControl(String(w.toolId))}  ${stripControl(String(w.sha12))}`);
  } catch (e) {
    reportError(d, e, true);
  }
}
