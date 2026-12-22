/** `writes enable mcp_<id> --door agent`: approving a user MCP server's tools by exact name. */

import { stripControl } from "../captures-format.ts";
import { type ConnectorWritesDeps, isRecord } from "./deps.ts";
import { reportError } from "./refusals.ts";

/** Hash prefixes and tool names come from the server and the reply: print neither with a control character. */
function clean(v: unknown): string {
  return stripControl(String(v));
}

interface UserMcpListedTool {
  toolId?: unknown;
  sha12?: unknown;
  state?: unknown;
}

const USER_MCP_STATE_TEXT: Readonly<Record<string, string>> = {
  will_be_approved: "not approved yet",
  already_approved: "already approved",
  reapproved_changed: "approved before, definition changed (approving again replaces it)",
};

/** The list-only reply: each tool with its state and hash prefix, then the exact command. Asks nothing. */
function logUserMcpTools(
  d: ConnectorWritesDeps,
  service: string,
  r: Record<string, unknown>,
): void {
  const tools = (Array.isArray(r["tools"]) ? r["tools"] : []) as UserMcpListedTool[];
  const notApprovable = Array.isArray(r["notApprovable"]) ? r["notApprovable"] : [];
  if (tools.length === 0) {
    d.log(`${service} lists no tools that can be approved.`);
  } else {
    d.log(
      `${service} lists ${String(tools.length)} ${tools.length === 1 ? "tool" : "tools"}. Nothing was asked and nothing was approved.`,
    );
  }
  const width = tools.reduce((w, t) => Math.max(w, clean(t.toolId).length), 0);
  for (const t of tools) {
    const text = USER_MCP_STATE_TEXT[String(t.state)] ?? clean(t.state);
    d.log(`  ${clean(t.toolId).padEnd(width)}  ${clean(t.sha12)}  ${text}`);
  }
  if (notApprovable.length > 0) {
    d.log(
      `Not approvable (a name may use letters, digits, _ and - only): ${notApprovable.map(clean).join(", ")}`,
    );
  }
  const omitted = typeof r["omitted"] === "number" && r["omitted"] > 0 ? r["omitted"] : 0;
  if (omitted > 0) {
    d.log(
      `${String(omitted)} more ${omitted === 1 ? "tool is" : "tools are"} listed but not shown. A tool can still be approved by its exact name with --approve <tool>.`,
    );
  }
  const todo = tools.filter((t) => t.state !== "already_approved");
  if (todo.length > 0) {
    d.log("To approve tools for outside agents, name each one:");
    const approveFlags = todo.map((t) => `--approve ${clean(t.toolId)}`).join(" ");
    d.log(`  nimbus connector writes enable ${service} --door agent ${approveFlags}`);
  } else if (tools.length > 0) {
    d.log("Every listed tool is approved for outside agents already.");
  }
}

/**
 * `enable mcp_<id> --door agent [--approve <tool> ...]`: the person-only approval, by exact tool name,
 * of a user MCP server's tools. With no `--approve` the gateway lists the tools and asks nothing.
 */
export async function runUserMcpEnable(
  d: ConnectorWritesDeps,
  service: string,
  approve: string[],
): Promise<void> {
  try {
    const res = await d.call(
      "connector.writesEnable",
      { service, door: "agent", ...(approve.length === 0 ? {} : { approve }) },
      { agentDoor: true },
    );
    const r = isRecord(res) ? res : {};
    if (r["listOnly"] === true) {
      logUserMcpTools(d, service, r);
      return;
    }
    const writes = (Array.isArray(r["writes"]) ? r["writes"] : []) as UserMcpListedTool[];
    d.log(
      `Approved: ${String(r["approved"])} ${r["approved"] === 1 ? "tool" : "tools"} approved for outside agents on ${service}.`,
    );
    for (const w of writes) d.log(`  ${clean(w.toolId)}  ${clean(w.sha12)}`);
    d.log(
      "Each call an agent proposes still asks you and shows its exact input. A tool whose listed definition changes is suspended until you approve it again by name. The hash covers what the server lists, not what its code does.",
    );
  } catch (e) {
    reportError(d, e, true, true);
  }
}
