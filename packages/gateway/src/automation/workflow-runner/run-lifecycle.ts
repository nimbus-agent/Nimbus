/** How a run ends: finalised or blocked, recorded and audited, with the owner told at most once. */

import { emitRunCompletedAudit } from "../workflow-run-audit.ts";
import { pruneWorkflowRuns } from "../workflow-run-history.ts";
import { blockWorkflowRunRow, finishWorkflowRunRow } from "../workflow-store.ts";
import type {
  RunWorkflowExecutionParams,
  RunWorkflowExecutionResult,
  SkippedRunInfo,
  StepExecOutcome,
} from "./types.ts";

const RUN_RETENTION_PER_WORKFLOW = 100;

export function finalizeRun(
  p: RunWorkflowExecutionParams,
  wf: { id: string; name: string },
  runId: string,
  status: string,
  startedAt: number,
  errorMsg: string | null,
  stepsNotTaken = 0,
): void {
  finishWorkflowRunRow(p.db, runId, status, Date.now(), errorMsg);
  emitRunCompletedAudit({
    db: p.db,
    runId,
    workflowName: wf.name,
    status,
    startedAt,
    dryRun: p.dryRun,
    ...(p.paramsOverride !== undefined && { paramsOverride: p.paramsOverride }),
    ...(errorMsg !== null && { errorMsg }),
    ...(stepsNotTaken > 0 && { stepsNotTaken }),
    ...(p.trigger !== undefined && { trigger: p.trigger }),
  });
  pruneWorkflowRuns(p.db, wf.id, RUN_RETENTION_PER_WORKFLOW);
}

/**
 * Stops the run at `stepIndex`: it is recorded `blocked_on_approval` (never pruned), audited, and the
 * owner is told once. Nothing is dispatched for this or any later step. A notifier that throws
 * cannot undo the block.
 */
function blockRun(
  p: RunWorkflowExecutionParams,
  wf: { id: string; name: string },
  runId: string,
  startedAt: number,
  blocked: { stepIndex: number; label: string; message: string },
): void {
  blockWorkflowRunRow(p.db, runId, blocked.stepIndex, Date.now(), blocked.message);
  emitRunCompletedAudit({
    db: p.db,
    runId,
    workflowName: wf.name,
    status: "blocked_on_approval",
    startedAt,
    dryRun: false,
    errorMsg: blocked.message,
    ...(p.trigger !== undefined && { trigger: p.trigger }),
  });
  pruneWorkflowRuns(p.db, wf.id, RUN_RETENTION_PER_WORKFLOW);
  try {
    p.onBlocked?.({
      runId,
      workflowName: wf.name,
      stepIndex: blocked.stepIndex,
      stepLabel: blocked.label,
    });
  } catch {
    // The run is already blocked and recorded; a failed notification must not change that.
  }
}

export type RunLoop = {
  readonly p: RunWorkflowExecutionParams;
  readonly wf: { id: string; name: string };
  readonly runId: string;
  readonly now: number;
  readonly stepResults: RunWorkflowExecutionResult["stepResults"];
  notTaken: number;
};

/** Records one step's outcome; returns the run's final status when that outcome ends the run. */
export function settleStepOutcome(
  run: RunLoop,
  i: number,
  outcome: StepExecOutcome,
): RunWorkflowExecutionResult["status"] | undefined {
  const { p, wf, runId, now, stepResults } = run;
  const label = outcome.label;
  switch (outcome.kind) {
    case "blocked":
      stepResults.push({ label, status: "blocked", output: outcome.message });
      blockRun(p, wf, runId, now, { stepIndex: i, label, message: outcome.message });
      return "blocked_on_approval";
    case "not_taken": {
      run.notTaken++;
      stepResults.push({
        label,
        status: "not_taken",
        output: outcome.message,
        guard: outcome.guard,
      });
      // A resume was asked to answer a prompt for THIS step. If its condition no longer holds on
      // the fresh counts, stop: later steps would run on data the owner never saw.
      if (p.resume?.blockedStep !== i) return undefined;
      const message = lapsedMessage(outcome);
      stepResults.push({ label, status: "condition_lapsed", output: message });
      finalizeRun(p, wf, runId, "condition_lapsed", now, message, run.notTaken);
      return "condition_lapsed";
    }
    case "ok":
      stepResults.push({ label, status: outcome.status ?? "done", output: outcome.reply });
      return undefined;
    case "skipped_run":
      stepResults.push({ label, status: "skipped", output: outcome.message });
      finalizeRun(p, wf, runId, "skipped", now, outcome.message, run.notTaken);
      notifySkipped(p, { runId, workflowName: wf.name, reason: outcome.message });
      return "skipped";
    case "err":
      stepResults.push({ label, status: "error", error: outcome.message });
      if (!outcome.halt) return undefined;
      finalizeRun(p, wf, runId, "error", now, outcome.message, run.notTaken);
      return "error";
  }
}

/** Tells the owner once that a report run was skipped; a notifier that throws cannot change the outcome. */
function notifySkipped(p: RunWorkflowExecutionParams, info: SkippedRunInfo): void {
  try {
    p.onSkipped?.(info);
  } catch {
    // The run is already recorded `skipped`; a failed notification must not change that.
  }
}

/** The fixed text of a resumed run that stopped because the blocked step's condition lapsed. */
function lapsedMessage(outcome: { message: string }): string {
  return `the condition no longer holds (${outcome.message}); nothing was done for this step and the steps after it were not run; run the workflow again to evaluate it fresh`;
}
