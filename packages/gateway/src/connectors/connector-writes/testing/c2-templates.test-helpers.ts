import { serviceOf } from "../../../engine/service-of.ts";
import { mcpClientToolKey } from "../../lazy-mesh/tool-map.ts";
import { CONNECTOR_WRITE_ROWS } from "../index.ts";
import { buildConnectorWritePreviewFrom, type ConnectorWritePreview } from "../preview.ts";
import type { ConnectorWriteRow } from "../types.ts";

export const C2_ROWS = [
  "github_branch_create",
  "github_pr_create",
  "github_pr_update",
  "gitlab_branch_create",
  "gitlab_mr_create",
  "gitlab_mr_update",
] as const;
export type C2Row = (typeof C2_ROWS)[number];

/** The 0.6.0 input-schema keys of each row, spelled out from the connector source (sorted). */
export const SCHEMA_KEYS: Readonly<Record<C2Row, readonly string[]>> = {
  github_branch_create: ["branch", "expectedSha", "fromRef", "owner", "repo"],
  github_pr_create: ["base", "body", "draft", "head", "owner", "repo", "title"],
  github_pr_update: ["base", "body", "owner", "pullNumber", "repo", "title"],
  gitlab_branch_create: ["branch", "expectedSha", "fromRef", "projectPath"],
  gitlab_mr_create: ["description", "projectPath", "sourceBranch", "targetBranch", "title"],
  gitlab_mr_update: ["description", "mergeRequestIid", "projectPath", "targetBranch", "title"],
};

/** The before-reader tool of each row that has one, and the input keys that tool's schema declares. */
export const READERS: Readonly<
  Partial<Record<C2Row, { readonly tool: string; readonly keys: readonly string[] }>>
> = {
  github_branch_create: { tool: "github_ref_get", keys: ["owner", "ref", "repo"] },
  github_pr_create: { tool: "github_ref_get", keys: ["owner", "ref", "repo"] },
  github_pr_update: { tool: "github_pr_get", keys: ["owner", "pullNumber", "repo"] },
  gitlab_mr_update: { tool: "gitlab_mr_get", keys: ["mergeRequestIid", "projectPath"] },
};

export const CLEAN: Readonly<Record<C2Row, Record<string, unknown>>> = {
  github_branch_create: { owner: "acme", repo: "api", branch: "fix/x", fromRef: "main" },
  github_pr_create: {
    owner: "acme",
    repo: "api",
    head: "fix/x",
    base: "main",
    title: "Fix x",
    body: "Details",
    draft: true,
  },
  github_pr_update: { owner: "acme", repo: "api", pullNumber: 42, title: "New title" },
  gitlab_branch_create: { projectPath: "grp/api", branch: "fix/x", fromRef: "main" },
  gitlab_mr_create: {
    projectPath: "grp/api",
    sourceBranch: "fix/x",
    targetBranch: "main",
    title: "Fix x",
  },
  gitlab_mr_update: { projectPath: "grp/api", mergeRequestIid: 7, title: "New title" },
};

export function rowOf(toolId: string): ConnectorWriteRow {
  const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === toolId);
  if (r === undefined) throw new Error(`no row ${toolId}`);
  return r;
}

export function previewOf(
  toolId: C2Row,
  input: Record<string, unknown>,
  before?: ConnectorWritePreview["before"],
): ConnectorWritePreview {
  const r = rowOf(toolId);
  const p = buildConnectorWritePreviewFrom(
    {
      type: r.actionType,
      origin: "model",
      payload: { mcpToolId: mcpClientToolKey(serviceOf(r.actionType), toolId), input },
    },
    CONNECTOR_WRITE_ROWS,
    () => "personal",
  );
  if (p === undefined) throw new Error(`no preview for ${toolId}`);
  return before === undefined ? p : { ...p, before };
}
export const mcp = (value: unknown) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});
