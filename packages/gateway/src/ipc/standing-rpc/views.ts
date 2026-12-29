/** What `standing.*` answers about rules, open suggestions and past fires. */

import type { Database } from "bun:sqlite";
import { parseWorkflowSteps, workflowStepsSha256 } from "../../automation/workflow-steps.ts";
import { listFires, ruleState } from "../../standing/standing-rule-store.ts";
import { windowLabel } from "../../standing/standing-rule-text.ts";
import type { StandingRule } from "../../standing/standing-rule-types.ts";
import type { StandingSuggestion } from "../../standing/standing-suggestion-store.ts";
import { recordOrEmpty } from "../../util/json-object.ts";
import { sha256HexEqualConstantTime } from "../../util/timing-safe-compare.ts";
import { idOf, requireRule, type StandingRpcCtx } from "./context.ts";

/** What `list` and `show` return for one rule: the stored row plus its current state. */
export function viewOf(db: Database, rule: StandingRule, now: number): Record<string, unknown> {
  const wf = db.query("SELECT name FROM workflow WHERE id = ?").get(rule.workflowId) as
    | { name: string }
    | null
    | undefined;
  return {
    id: rule.id,
    state: ruleState(rule, now),
    workflowId: rule.workflowId,
    workflowName: wf?.name ?? null,
    workflowSha256: rule.workflowSha256,
    stepIndex: rule.stepIndex,
    actionType: rule.actionType,
    toolId: rule.toolId,
    scope: rule.scope,
    window: rule.window === undefined ? null : { ...rule.window, label: windowLabel(rule.window) },
    createdAt: rule.createdAt,
    expiresAt: rule.expiresAt,
    maxActions: rule.maxActions,
    actionsUsed: rule.actionsUsed,
    lastFiredAt: rule.lastFiredAt ?? null,
    pausedAt: rule.pausedAt ?? null,
    revokedAt: rule.revokedAt ?? null,
    approvalAuditId: rule.approvalAuditId,
  };
}

type CurrentWorkflow = {
  readonly name: string;
  readonly steps: ReturnType<typeof parseWorkflowSteps>;
  readonly sha: string;
};

/** The stored workflow a suggestion names, as it is now; `undefined` when it is gone or does not parse. */
export function currentWorkflowOf(db: Database, workflowId: string): CurrentWorkflow | undefined {
  const row = db.query("SELECT name, steps_json FROM workflow WHERE id = ?").get(workflowId) as {
    name: string;
    steps_json: string;
  } | null;
  if (row === null) return undefined;
  try {
    const steps = parseWorkflowSteps(row.steps_json);
    return { name: row.name, steps, sha: workflowStepsSha256(steps) };
  } catch {
    return undefined;
  }
}

/** One open suggestion for the owner; `undefined` when its workflow changed or is gone (it is stale). */
export function suggestionView(
  db: Database,
  s: StandingSuggestion,
): Record<string, unknown> | undefined {
  const wf = currentWorkflowOf(db, s.workflowId);
  if (wf === undefined || !sha256HexEqualConstantTime(wf.sha, s.workflowSha256)) return undefined;
  const step = wf.steps[s.stepIndex];
  return {
    id: s.id,
    workflowId: s.workflowId,
    workflowName: wf.name,
    workflowSha256: s.workflowSha256,
    stepIndex: s.stepIndex,
    stepLabel: step?.label ?? `step-${String(s.stepIndex + 1)}`,
    toolId: step?.kind === "write" ? step.tool : null,
    streak: s.streak,
    createdAt: s.createdAt,
    status: s.status,
  };
}

type AuditRef = { id: number; timestamp: number; rowHash: string };

/** The standing-approved audit rows, by the fire id their `action_json` names (truncation-safe). */
function auditRowsByFire(db: Database): Map<string, AuditRef> {
  const rows = db
    .query(
      "SELECT id, timestamp, row_hash AS rowHash, action_json AS actionJson FROM audit_log WHERE hitl_status = 'standing_approved'",
    )
    .all() as Array<AuditRef & { actionJson: string }>;
  const out = new Map<string, AuditRef>();
  for (const r of rows) {
    const m = /"fireId":"(sf_[0-9a-f]{16})"/.exec(r.actionJson);
    if (m?.[1] !== undefined)
      out.set(m[1], { id: r.id, timestamp: r.timestamp, rowHash: r.rowHash });
  }
  return out;
}

export function firesOf(ctx: StandingRpcCtx, params: unknown): Record<string, unknown> {
  const raw = recordOrEmpty(params)["id"];
  const ruleId = raw === undefined ? undefined : idOf(params);
  if (ruleId !== undefined) requireRule(ctx.db, ruleId);
  const audits = auditRowsByFire(ctx.db);
  return {
    fires: listFires(ctx.db, ruleId).map((f) => {
      const a = audits.get(f.fireId);
      return {
        ...f,
        // A fire with no audit row is shown as such, never silently dropped.
        audit: a ?? null,
      };
    }),
  };
}
