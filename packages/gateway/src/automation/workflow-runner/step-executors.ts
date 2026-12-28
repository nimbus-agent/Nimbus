/**
 * Running one step of each kind that has an effect or a result: a model step, a declared query and a
 * write. The runner decides a step's guard before any of these is called.
 */

import {
  isObsidianWriteGrantApproved,
  OBSIDIAN_APPEND_TOOL_ID,
} from "../../connectors/connector-writes/enablement-store.ts";
import { runConversationalAgent } from "../../engine/run-conversational-agent.ts";
import { runDeclaredQuery } from "../declared-query.ts";
import { stepLabelOf } from "../workflow-dry-run.ts";
import type { GuardEvaluation } from "../workflow-guard.ts";
import type { QueryWorkflowStep, RunWorkflowStep, WriteWorkflowStep } from "../workflow-steps.ts";
import { updateWorkflowRunStepRow } from "../workflow-store.ts";
import { buildWriteActions, runWriteStep, type WriteStepRun } from "../workflow-write-step.ts";
import { OBSIDIAN_WRITES_OFF_MESSAGE, WORKFLOW_NEEDS_MODEL_MESSAGE } from "./messages.ts";
import type { RunState, RunWorkflowExecutionParams, StepExecOutcome } from "./types.ts";

/** Records how a step ended, on its step row. */
export function finishStepRow(
  p: RunWorkflowExecutionParams,
  runId: string,
  stepIndex: number,
  status: string,
  detail: Record<string, unknown>,
): void {
  updateWorkflowRunStepRow(p.db, runId, stepIndex, {
    status,
    resultJson: JSON.stringify(detail),
    finishedAt: Date.now(),
  });
}

export function errorOutcome(label: string, err: unknown, halt: boolean): StepExecOutcome {
  return { kind: "err", label, message: err instanceof Error ? err.message : String(err), halt };
}

export async function executeRunStep(
  p: RunWorkflowExecutionParams,
  runId: string,
  stepIndex: number,
  step: RunWorkflowStep,
  outputs: string[],
): Promise<StepExecOutcome> {
  const label = stepLabelOf(step, stepIndex);
  const prior =
    outputs.length > 0
      ? `Prior step outputs (summarize, do not repeat verbatim):\n${outputs.join("\n---\n")}\n\n`
      : "";
  const prompt = `${prior}Workflow step ${String(stepIndex + 1)} (${label}):\n${step.run}`;

  if (p.stream) {
    p.sendChunk(`\n— Step ${String(stepIndex + 1)}: ${label} —\n`);
  }

  try {
    if (p.agent === undefined) throw new Error(WORKFLOW_NEEDS_MODEL_MESSAGE);
    const runner = p.conversationalRunner ?? runConversationalAgent;
    const { reply } = await runner({
      agent: p.agent,
      input: prompt,
      userText: step.run,
      stream: p.stream,
      sendChunk: p.sendChunk,
    });
    outputs.push(reply);
    finishStepRow(p, runId, stepIndex, "done", { reply });
    return { kind: "ok", label, reply };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    finishStepRow(p, runId, stepIndex, "error", { error: msg });
    return errorOutcome(label, err, step.continueOnError !== true);
  }
}

export function executeQueryStep(
  p: RunWorkflowExecutionParams,
  runId: string,
  stepIndex: number,
  step: QueryWorkflowStep,
  state: RunState,
): StepExecOutcome {
  const label = stepLabelOf(step, stepIndex);
  try {
    const r = (p.queryRunner ?? runDeclaredQuery)(p.db, step.query);
    // `rows >= limit`: the SELECT hit its limit, so the count is only a lower bound (D1).
    state.queries.set(step.label, {
      index: stepIndex,
      values: r.values,
      capped: r.rows >= step.query.limit,
    });
    const reply = `selected ${String(r.values.length)}; dropped ${String(r.dropped)} (not an id)`;
    finishStepRow(p, runId, stepIndex, "done", { selected: r.values.length, dropped: r.dropped });
    return { kind: "ok", label, reply };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    finishStepRow(p, runId, stepIndex, "error", { error: msg });
    // A query that cannot run leaves the writes that read it with nothing to act on: halt.
    return errorOutcome(label, err, true);
  }
}

export async function executeWriteStep(
  p: RunWorkflowExecutionParams,
  runId: string,
  stepIndex: number,
  step: WriteWorkflowStep,
  state: RunState,
  guard: GuardEvaluation | undefined,
): Promise<StepExecOutcome> {
  const label = stepLabelOf(step, stepIndex);
  const halt = step.continueOnError !== true;
  const finish = (status: string, detail: Record<string, unknown>): void =>
    finishStepRow(p, runId, stepIndex, status, detail);
  if (p.writeExecutor === undefined) {
    const message = "this gateway cannot run write steps (no write executor)";
    finish("error", { error: message });
    return { kind: "err", label, message, halt };
  }
  const run: WriteStepRun = {
    workflowId: state.workflowId,
    workflowSha256: state.workflowSha256,
    stepIndex,
    runId,
    trigger: p.trigger,
    queries: state.queries,
    reports: state.reports,
    signal: p.signal,
    ...(guard !== undefined && { guard }),
  };
  try {
    if (
      step.tool === OBSIDIAN_APPEND_TOOL_ID &&
      !isObsidianWriteGrantApproved(p.db) &&
      buildWriteActions(step, run).length > 0
    ) {
      finish("error", { error: OBSIDIAN_WRITES_OFF_MESSAGE });
      return { kind: "err", label, message: OBSIDIAN_WRITES_OFF_MESSAGE, halt };
    }
    const out = await runWriteStep(step, run, p.writeExecutor);
    if (out.status === "error") {
      finish("error", { error: out.message, dispatched: out.dispatched });
      return { kind: "err", label, message: out.message, halt };
    }
    if (out.status === "blocked") {
      finish("blocked", { message: out.message, dispatched: out.dispatched });
      return { kind: "blocked", label, message: out.message };
    }
    finish(out.status, { message: out.message, dispatched: out.dispatched });
    return { kind: "ok", label, reply: out.message, status: out.status };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    finish("error", { error: msg });
    return errorOutcome(label, err, halt);
  }
}
