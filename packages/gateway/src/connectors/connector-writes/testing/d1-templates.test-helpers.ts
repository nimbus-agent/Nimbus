import { expect } from "bun:test";
import { createBeforeStateRunner } from "../../../engine/before-state.ts";
import { serviceOf } from "../../../engine/service-of.ts";
import type { PlannedAction } from "../../../engine/types.ts";
import { mcpClientToolKey } from "../../lazy-mesh/tool-map.ts";
import { D1_SHA } from "../d1-golden.test-helpers.ts";
import { CONNECTOR_WRITE_ROWS } from "../index.ts";
import { buildConnectorWritePreviewFrom, renderConnectorWritePreviewLines } from "../preview.ts";
import type { ConnectorWriteRow } from "../types.ts";

/** The 27 Wave 4 rows the model is offered (each has a reader and a confirm text). */
export const OFFERED = [
  "github_pr_merge",
  "github_branch_delete",
  "github_tag_create",
  "gitlab_mr_merge",
  "jenkins_build_trigger",
  "jenkins_build_abort",
  "gha_run_trigger",
  "gha_run_cancel",
  "circleci_pipeline_trigger",
  "circleci_job_cancel",
  "gitlab_pipeline_retry",
  "gitlab_pipeline_cancel",
  "aws_ecs_service_update",
  "aws_lambda_invoke",
  "aws_ec2_instance_stop",
  "aws_ec2_instance_start",
  "argocd_app_sync",
  "argocd_app_rollback",
  "flux_kustomization_reconcile",
  "flux_helmrelease_reconcile",
  "mlflow_model_promote",
  "mlflow_model_transition_stage",
  "snowflake_tag_set",
  "snowflake_comment_set",
  "onedrive_item_delete",
  "outlook_calendar_delete",
  "apple_calendar_event_delete",
] as const;

/** A preview and a reader, but never offered (no head-commit precondition to send). */
export const READER_NEVER_OFFERED = ["bitbucket_pr_merge"] as const;

/**
 * A preview and a confirm text but no reader: their natural reads are `az` / `gcloud` reads, which
 * the code-execution class keeps out of `isReadOnlyToolId`, so the before-read dispatcher would
 * refuse them (see `cloud-infra.ts`).
 */
export const PREVIEW_ONLY = [
  "azure_app_service_restart",
  "azure_aks_node_pool_scale",
  "gcp_cloud_run_deploy",
] as const;

export const WITH_PREVIEW = [...OFFERED, ...READER_NEVER_OFFERED, ...PREVIEW_ONLY] as const;
export const sortedKeys = (keys: Iterable<string>): string[] =>
  [...keys].sort((a, b) => a.localeCompare(b));

export function rowOf(toolId: string): ConnectorWriteRow {
  const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === toolId);
  if (r === undefined) throw new Error(`no row ${toolId}`);
  return r;
}

function actionOf(toolId: string, input: Record<string, unknown>): PlannedAction {
  const r = rowOf(toolId);
  return {
    type: r.actionType,
    origin: "model",
    payload: { mcpToolId: mcpClientToolKey(serviceOf(r.actionType), toolId), input },
  };
}

export function linesOf(toolId: string, input: Record<string, unknown>): string[] {
  const p = buildConnectorWritePreviewFrom(
    actionOf(toolId, input),
    CONNECTOR_WRITE_ROWS,
    () => "personal",
  );
  if (p === undefined) throw new Error(`no preview for ${toolId}`);
  expect(p.otherFields, toolId).toEqual([]);
  return renderConnectorWritePreviewLines(p);
}

// ---- readers: args, selectors, guards ---------------------------------------------------------

export const mcp = (value: unknown) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});
const fieldMap = (fields: readonly { label: string; value: string }[]): Record<string, string> =>
  Object.fromEntries(fields.map((f) => [f.label, f.value]));

export function selectOf(toolId: string, reply: unknown, picked: Record<string, unknown> = {}) {
  const reader = rowOf(toolId).before;
  if (reader === undefined) throw new Error(toolId);
  return fieldMap(reader.select(reply, picked, undefined));
}

/** The fixed reason of a row's guard; the row must have one. */
export function guardReasonOf(toolId: string): string {
  const reason = rowOf(toolId).before?.guard?.reason;
  if (reason === undefined) throw new Error(`${toolId} has no guard`);
  return reason;
}

/** The input the first before-read was dispatched with. */
export function sentInput(a: PlannedAction | undefined): unknown {
  const payload: unknown = a?.payload;
  return typeof payload === "object" && payload !== null
    ? (payload as { input?: unknown }).input
    : undefined;
}

/** Run a row's real reader through the real runner against a fake dispatcher. */
export async function readThrough(
  toolId: string,
  input: Record<string, unknown>,
  reply: unknown | (() => unknown),
) {
  const seen: PlannedAction[] = [];
  const out = await createBeforeStateRunner().read(actionOf(toolId, input), {
    gate: async (a) => {
      seen.push(a);
      return "proceed";
    },
    dispatch: async () => (typeof reply === "function" ? (reply as () => unknown)() : reply),
  });
  return { out, seen };
}

// ---- group A -----------------------------------------------------------------------------------

export const GH_PR = {
  title: "Fix login",
  state: "open",
  merged: false,
  draft: false,
  mergeable_state: "clean",
  head: { ref: "fix-x", sha: D1_SHA },
  base: { ref: "main" },
  commits: 3,
  changed_files: 5,
  additions: 40,
  deletions: 7,
  user: { login: "alice" },
  body: "BODY-MUST-NOT-SHOW",
};

export const GL_MR = {
  title: "Add cache",
  state: "opened",
  source_branch: "feat/cache",
  target_branch: "main",
  sha: D1_SHA,
  draft: false,
  detailed_merge_status: "mergeable",
  has_conflicts: false,
  squash: true,
  force_remove_source_branch: false,
  changes_count: "4",
  description: "DESCRIPTION-MUST-NOT-SHOW",
};
