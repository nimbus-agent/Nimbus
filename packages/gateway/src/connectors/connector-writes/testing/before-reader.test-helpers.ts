import { createBeforeStateRunner } from "../../../engine/before-state.ts";
import { serviceOf } from "../../../engine/service-of.ts";
import type { PlannedAction } from "../../../engine/types.ts";
import { mcpClientToolKey } from "../../lazy-mesh/tool-map.ts";
import { CONNECTOR_WRITE_ROWS } from "../index.ts";
import { buildConnectorWritePreviewFrom } from "../preview.ts";
import type { ConnectorWriteRow } from "../types.ts";

export const ESC = String.fromCodePoint(0x1b);
export const RLO = String.fromCodePoint(0x202e);
export const HOSTILE = `a${RLO}b\nApproved: yes${ESC}[2K`;

/** An MCP CallToolResult, the shape the mesh dispatcher returns as is. */
export const mcp = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
export const JIRA = {
  key: "NIM-1",
  fields: {
    summary: "Fix login",
    status: { name: "In Progress" },
    issuetype: { name: "Bug" },
    description: { type: "doc", content: [] },
    comment: { comments: [{ body: "COMMENT-MUST-NOT-SHOW" }] },
  },
};

export const without = (o: Record<string, unknown>, k: string): Record<string, unknown> => {
  const c = { ...o };
  delete c[k];
  return c;
};

export function realRow(toolId: string): ConnectorWriteRow {
  const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === toolId);
  if (r === undefined) throw new Error(`no row ${toolId}`);
  return r;
}

export function writeAction(r: ConnectorWriteRow, input: Record<string, unknown>): PlannedAction {
  return {
    type: r.actionType,
    origin: "model",
    payload: { mcpToolId: mcpClientToolKey(serviceOf(r.actionType), r.toolId), input },
  };
}

export async function runReal(toolId: string, input: Record<string, unknown>, reply: unknown) {
  const seen: PlannedAction[] = [];
  const out = await createBeforeStateRunner().read(writeAction(realRow(toolId), input), {
    gate: async () => "proceed",
    dispatch: async (a) => {
      seen.push(a);
      return reply;
    },
  });
  return { out, seen };
}

export function previewFor(toolId: string, input: Record<string, unknown>) {
  const r = realRow(toolId);
  const p = buildConnectorWritePreviewFrom(writeAction(r, input), CONNECTOR_WRITE_ROWS);
  if (p === undefined) throw new Error(`no preview for ${toolId}`);
  return p;
}
