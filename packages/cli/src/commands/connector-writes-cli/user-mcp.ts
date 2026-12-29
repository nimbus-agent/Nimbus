/** `writes enable mcp_<id> --door agent|model`: approving a user MCP server's tools by exact name. */

import { isRecord } from "../../lib/json-object.ts";
import { stripControl } from "../captures-format.ts";
import type { ConnectorWritesDeps } from "./deps.ts";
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

type Door = "agent" | "model";

const DOOR_TEXT: Readonly<Record<Door, string>> = {
  agent: "outside agents",
  model: "your own model",
};

const USER_MCP_STATE_TEXT: Readonly<Record<string, string>> = {
  will_be_approved: "not approved yet",
  already_approved: "already approved",
  reapproved_changed: "approved before, definition changed (approving again replaces it)",
};

function logNotApprovable(
  d: ConnectorWritesDeps,
  service: string,
  names: unknown[],
  door: Door,
): void {
  if (names.length === 0) return;
  // The model is offered `<server>__<tool>`, which no model accepts past 64 characters.
  const length =
    door === "model" ? `, and ${service}__<tool> may be at most 64 characters long` : "";
  d.log(
    `Not approvable (a name may use letters, digits, _ and - only${length}): ${names.map(clean).join(", ")}`,
  );
}

function logOmitted(d: ConnectorWritesDeps, raw: unknown): void {
  const omitted = typeof raw === "number" && raw > 0 ? raw : 0;
  if (omitted === 0) return;
  d.log(
    `${String(omitted)} more ${omitted === 1 ? "tool is" : "tools are"} listed but not shown. A tool can still be approved by its exact name with --approve <tool>.`,
  );
}

/** The exact command for the tools still to approve, or that there is none left. */
function logApprovalCommand(
  d: ConnectorWritesDeps,
  service: string,
  tools: UserMcpListedTool[],
  door: Door,
): void {
  const todo = tools.filter((t) => t.state !== "already_approved");
  if (todo.length > 0) {
    d.log(`To approve tools for ${DOOR_TEXT[door]}, name each one:`);
    const approveFlags = todo.map((t) => `--approve ${clean(t.toolId)}`).join(" ");
    d.log(`  nimbus connector writes enable ${service} --door ${door} ${approveFlags}`);
  } else if (tools.length > 0) {
    d.log(`Every listed tool is approved for ${DOOR_TEXT[door]} already.`);
  }
}

/** The list-only reply: each tool with its state and hash prefix, then the exact command. Asks nothing. */
function logUserMcpTools(
  d: ConnectorWritesDeps,
  service: string,
  r: Record<string, unknown>,
  door: Door,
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
  logNotApprovable(d, service, notApprovable, door);
  logOmitted(d, r["omitted"]);
  if (r["firstUse"] === true) {
    d.log("Your model has not used this server yet. Its first use approves the tools listed then.");
    return;
  }
  logApprovalCommand(d, service, tools, door);
}

/**
 * `enable mcp_<id> --door agent|model [--approve <tool> ...]`: the person-only approval, by exact tool name,
 * of a user MCP server's tools. With no `--approve` the gateway lists the tools and asks nothing.
 */
export async function runUserMcpEnable(
  d: ConnectorWritesDeps,
  service: string,
  approve: string[],
  door: Door,
): Promise<void> {
  try {
    const res = await d.call(
      "connector.writesEnable",
      { service, door, ...(approve.length === 0 ? {} : { approve }) },
      { agentDoor: true },
    );
    const r = isRecord(res) ? res : {};
    if (r["listOnly"] === true) {
      logUserMcpTools(d, service, r, door);
      return;
    }
    const writes = (Array.isArray(r["writes"]) ? r["writes"] : []) as UserMcpListedTool[];
    d.log(
      `Approved: ${String(r["approved"])} ${r["approved"] === 1 ? "tool" : "tools"} approved for ${DOOR_TEXT[door]} on ${service}.`,
    );
    for (const w of writes) d.log(`  ${clean(w.toolId)}  ${clean(w.sha12)}`);
    if (typeof r["alsoPinned"] === "number") {
      d.log(
        `The server's ${String(r["alsoPinned"])} other tools were approved as they are listed now.`,
      );
    }
    d.log(
      `Each call ${door === "agent" ? "an agent proposes" : "the model makes"} still asks you and shows its exact input. A tool whose listed definition changes is suspended until you approve it again by name. The hash covers what the server lists, not what its code does.`,
    );
  } catch (e) {
    reportError(d, e, true, door === "agent" ? "agent" : "model");
  }
}
