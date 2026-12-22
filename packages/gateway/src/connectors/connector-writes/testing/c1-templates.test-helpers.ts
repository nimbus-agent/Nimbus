import { CONNECTOR_WRITE_ROWS } from "../index.ts";
import type { ConnectorWriteRow } from "../types.ts";

export const C1_ROWS = [
  "gdrive_file_move",
  "gdrive_file_rename",
  "gdrive_file_trash",
  "onedrive_item_move",
  "github_pr_close",
  "pd_incident_acknowledge",
  "pd_incident_resolve",
  "pd_incident_escalate",
] as const;
export type C1Row = (typeof C1_ROWS)[number];

/** The 0.6.0 input-schema keys of each row, spelled out from the connector source (sorted). */
export const SCHEMA_KEYS: Readonly<Record<C1Row, readonly string[]>> = {
  gdrive_file_move: ["fileId", "newParentId", "removeParentId"],
  gdrive_file_rename: ["fileId", "newName"],
  gdrive_file_trash: ["fileId"],
  onedrive_item_move: ["itemId", "newName", "newParentId"],
  github_pr_close: ["owner", "pullNumber", "repo"],
  pd_incident_acknowledge: ["incidentId"],
  pd_incident_resolve: ["incidentId"],
  pd_incident_escalate: ["escalationLevel", "incidentId"],
};

/** The before-reader tool of each row and the input keys that tool's schema declares. */
export const READERS: Readonly<
  Record<string, { readonly tool: string; readonly keys: readonly string[] }>
> = {
  gdrive_file_move: { tool: "gdrive_file_metadata", keys: ["fileId"] },
  gdrive_file_rename: { tool: "gdrive_file_metadata", keys: ["fileId"] },
  gdrive_file_trash: { tool: "gdrive_file_metadata", keys: ["fileId"] },
  onedrive_item_move: { tool: "onedrive_item_get", keys: ["itemId"] },
  github_pr_close: { tool: "github_pr_get", keys: ["owner", "pullNumber", "repo"] },
  pd_incident_acknowledge: { tool: "pd_incident_get", keys: ["incidentId"] },
  pd_incident_resolve: { tool: "pd_incident_get", keys: ["incidentId"] },
  pd_incident_escalate: { tool: "pd_incident_get", keys: ["incidentId"] },
};

export const CLEAN: Readonly<Record<C1Row, Record<string, unknown>>> = {
  gdrive_file_move: { fileId: "F1", newParentId: "D2", removeParentId: "D1" },
  gdrive_file_rename: { fileId: "F1", newName: "Q3 plan.md" },
  gdrive_file_trash: { fileId: "F1" },
  onedrive_item_move: { itemId: "I1", newParentId: "P2", newName: "report.docx" },
  github_pr_close: { owner: "acme", repo: "api", pullNumber: 42 },
  pd_incident_acknowledge: { incidentId: "PABC123" },
  pd_incident_resolve: { incidentId: "PABC123" },
  pd_incident_escalate: { incidentId: "PABC123", escalationLevel: 2 },
};

export function rowOf(toolId: string): ConnectorWriteRow {
  const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === toolId);
  if (r === undefined) throw new Error(`no row ${toolId}`);
  return r;
}

// ---- the selectors, with realistic replies ---------------------------------------------------

export const mcp = (value: unknown) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});
