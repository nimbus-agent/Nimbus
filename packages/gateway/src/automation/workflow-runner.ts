import { randomUUID } from "node:crypto";
import { connectorWriteRowByToolId } from "../connectors/connector-write-registry.ts";
import { readIndexedUserVersion } from "../index/migrations/schema-refusal.ts";
import { type LearningConfig, learnFromStepRun } from "../standing/approval-learning.ts";
import { finishStepRow } from "./finish-step-row.ts";
import { stepLabelOf } from "./step-label.ts";
import { type DryObservation, observeGuardQueries, previewStep } from "./workflow-dry-run.ts";
import {
  evaluateGuard,
  type GuardEvaluation,
  guardRequiresPresence,
  guardText,
  observationText,
  type QueryCount,
} from "./workflow-guard.ts";
import { executeReportStep } from "./workflow-report-run.ts";
import {
  WORKFLOW_CHANGED_MESSAGE,
  WORKFLOW_NEEDS_MODEL_MESSAGE,
} from "./workflow-runner/messages.ts";
import { finalizeRun, type RunLoop, settleStepOutcome } from "./workflow-runner/run-lifecycle.ts";
import {
  errorOutcome,
  executeQueryStep,
  executeRunStep,
  executeWriteStep,
} from "./workflow-runner/step-executors.ts";
import type {
  RunState,
  RunWorkflowExecutionParams,
  RunWorkflowExecutionResult,
  StepExecOutcome,
} from "./workflow-runner/types.ts";
import {
  needsModel,
  nonRunStepLabels,
  parseWorkflowSteps,
  type RunWorkflowStep,
  type WorkflowStep,
  type WriteWorkflowStep,
  workflowStepsSha256,
} from "./workflow-steps.ts";
import {
  abandonWorkflowRunRow,
  getWorkflowByName,
  insertWorkflowRunRow,
  insertWorkflowRunStepRow,
} from "./workflow-store.ts";

export type {
  BlockedRunInfo,
  RunWorkflowExecutionParams,
  RunWorkflowExecutionResult,
  SkippedRunInfo,
  WorkflowResume,
} from "./workflow-runner/types.ts";
export type { WorkflowStep } from "./workflow-steps.ts";
export { WORKFLOW_CHANGED_MESSAGE, WORKFLOW_NEEDS_MODEL_MESSAGE };

/** Parses a workflow's `steps_json` (see `workflow-steps.ts`); kept under its old name. */
export function parseWorkflowStepsJson(stepsJson: string): WorkflowStep[] {
  return parseWorkflowSteps(stepsJson);
}

async function executeWorkflowStep(
  p: RunWorkflowExecutionParams,
  runId: string,
  stepIndex: number,
  step: WorkflowStep,
  state: RunState,
): Promise<StepExecOutcome> {
  insertWorkflowRunStepRow(p.db, {
    runId,
    stepIndex,
    label: stepLabelOf(step, stepIndex),
    status: "running",
    startedAt: Date.now(),
  });
  if (step.kind === "query") return executeQueryStep(p, runId, stepIndex, step, state);
  if (step.kind === "report") {
    const deps = { db: p.db, configDir: p.costConfigDir, now: p.now ?? Date.now };
    return executeReportStep(deps, runId, stepIndex, step, state.reports);
  }
  // The guard is decided HERE, before anything is built: a step that is not taken never reaches the
  // model, the executor, the standing-rule check or the learner (I55: a guard only removes runs).
  const decided = decideGuard(p, runId, stepIndex, step, state);
  if (decided.kind === "outcome") return decided.outcome;
  if (step.kind === "run") return executeRunStep(p, runId, stepIndex, step, state.outputs);
  const outcome = await executeWriteStep(p, runId, stepIndex, step, state, decided.evaluation);
  learnAfterWriteStep(p, runId, stepIndex, step, state);
  return outcome;
}

/** The step's guard: proceed (with the evaluation to record), or an outcome that ends the step. */
function decideGuard(
  p: RunWorkflowExecutionParams,
  runId: string,
  stepIndex: number,
  step: RunWorkflowStep | WriteWorkflowStep,
  state: RunState,
):
  | { kind: "proceed"; evaluation: GuardEvaluation | undefined }
  | { kind: "outcome"; outcome: StepExecOutcome } {
  if (step.when === undefined) return { kind: "proceed", evaluation: undefined };
  const label = stepLabelOf(step, stepIndex);
  let evaluation: GuardEvaluation;
  try {
    evaluation = evaluateGuard(step.when, state.queries);
  } catch (err) {
    // Fail closed: a guard that cannot be evaluated never lets the step run.
    const msg = err instanceof Error ? err.message : String(err);
    finishStepRow(p, runId, stepIndex, "error", { error: msg });
    return { kind: "outcome", outcome: errorOutcome(label, err, true) };
  }
  if (evaluation.holds) return { kind: "proceed", evaluation };
  const guard = guardText(step.when);
  const labels = step.when.map((g) => g.count);
  const observed = evaluation.observed.map((o, i) => ({
    query: labels[i],
    count: o.observed,
    capped: o.capped,
    holds: o.holds,
  }));
  finishStepRow(p, runId, stepIndex, "not_taken", { guard, observed });
  const counts = evaluation.observed.map((o) => observationText(o)).join(", ");
  return {
    kind: "outcome",
    outcome: { kind: "not_taken", label, message: `${guard}: selected ${counts}`, guard },
  };
}

/** Approval learning after a write step, whatever its status. It can never fail or change the run. */
function learnAfterWriteStep(
  p: RunWorkflowExecutionParams,
  runId: string,
  stepIndex: number,
  step: WriteWorkflowStep,
  state: RunState,
): void {
  const actionType = connectorWriteRowByToolId(step.tool)?.actionType;
  if (p.learning === undefined || p.dryRun || actionType === undefined) return;
  try {
    learnFromStepRun(
      p.db,
      {
        runId,
        stepIndex,
        workflowId: state.workflowId,
        workflowSha256: state.workflowSha256,
        workflowName: state.workflowName,
        stepLabel: stepLabelOf(step, stepIndex),
        ruleEligibleGuard: guardRequiresPresence(step.when),
        actionType,
        trigger: p.trigger,
        startedAt: state.startedAt,
      },
      p.learning,
    );
  } catch (err) {
    reportLearningFailure(p.learning, err);
  }
}

/** Reports a failed learning pass. A logger that itself throws is swallowed: learning never fails a run. */
function reportLearningFailure(learning: LearningConfig, err: unknown): void {
  try {
    learning.log?.(
      {
        event: "standing.learning.failed",
        error: err instanceof Error ? err.message : String(err),
      },
      "approval learning failed; the run is unaffected",
    );
  } catch {
    /* the diagnostic is best effort; the run's outcome stands */
  }
}

/** On a resumed run, an earlier write or run step is skipped; an earlier query step re-runs. */
function skippedOnResume(p: RunWorkflowExecutionParams, step: WorkflowStep, i: number): boolean {
  const reRun = step.kind === "query" || step.kind === "report";
  return p.resume !== undefined && i < p.resume.blockedStep && !reRun;
}

const DRY_AS_OF = "as of now; a real run re-reads the index";
const NOT_EVALUATED = "not evaluated: only the owner's CLI or desktop connection evaluates guards";

/** What a guard would do against the dry run's observations, as one owner-readable line. */
function dryEvaluation(
  when: NonNullable<RunWorkflowStep["when"]>,
  observed: ReadonlyMap<string, DryObservation> | undefined,
): string {
  if (observed === undefined) return NOT_EVALUATED;
  const queries = new Map<string, QueryCount>();
  for (const g of when) {
    const o = observed.get(g.count);
    if (o === undefined) return `cannot tell: query "${g.count}" was not read`;
    if ("error" in o) return `cannot tell: ${o.error}`;
    queries.set(g.count, o.count);
  }
  const ev = evaluateGuard(when, queries);
  const counts = ev.observed.map((o) => observationText(o)).join(", ");
  if (ev.holds) return `would run (selects ${counts}; ${DRY_AS_OF})`;
  const cappedFailure = ev.observed.some((o) => o.capped && !o.holds);
  return cappedFailure
    ? `would not run (selects ${counts}; a query hit its limit, so a comparison other than gt, gte or ne 0 cannot be established; ${DRY_AS_OF})`
    : `would not run (selects ${counts}; ${DRY_AS_OF})`;
}

function executeDryRun(
  p: RunWorkflowExecutionParams,
  wf: { id: string; name: string },
  steps: WorkflowStep[],
  runId: string,
  now: number,
  paramsOverrideJson: string | null,
): RunWorkflowExecutionResult {
  insertWorkflowRunRow(p.db, {
    id: runId,
    workflowId: wf.id,
    triggeredBy: p.triggeredBy,
    status: "preview",
    startedAt: now,
    dryRun: true,
    paramsOverrideJson,
  });
  finalizeRun(p, wf, runId, "preview", now, null);
  const observed = observeGuardQueries(p, steps);
  return {
    runId,
    status: "preview",
    dryRun: true,
    stepResults: steps.map((s, i) => previewStep(s, i, observed, dryEvaluation)),
  };
}

// A plain `p.signal?.aborted === true` expression, factored out only so
// TypeScript's control-flow narrowing doesn't (wrongly) treat the second
// call site as unreachable: `.aborted` can flip between calls via
// `AbortController.abort()`, but the compiler can't see that through two
// inline copies of the same property read, and a function call boundary is
// what resets its narrowing.
function isAborted(p: RunWorkflowExecutionParams): boolean {
  return p.signal?.aborted === true;
}

// Exported for direct unit testing of the empty-`steps` edge case: the sole
// production caller (`runWorkflowExecution`, via `parseWorkflowStepsJson`)
// currently rejects a workflow with zero executable steps before this ever
// runs, so that path can't be exercised end-to-end through the public RPC —
// but this function's own contract (honour an already-aborted signal) must
// not depend on a caller-side invariant that could change later.
export async function executeRealRunSteps(
  p: RunWorkflowExecutionParams,
  wf: { id: string; name: string },
  steps: WorkflowStep[],
  runId: string,
  now: number,
): Promise<RunWorkflowExecutionResult> {
  const state: RunState = {
    outputs: [],
    queries: new Map(),
    reports: new Map(),
    workflowId: wf.id,
    workflowSha256: workflowStepsSha256(steps),
    workflowName: wf.name,
    startedAt: now,
  };
  const run: RunLoop = { p, wf, runId, now, stepResults: [], notTaken: 0 };
  const { stepResults } = run;
  // Checked once up front too: a zero-step workflow never enters the loop
  // below, so without this an already-aborted signal would be ignored and
  // the run would finalise "done" instead of honouring the cancellation.
  if (isAborted(p)) {
    finalizeRun(p, wf, runId, "cancelled", now, "Run cancelled");
    return { runId, status: "cancelled", dryRun: false, stepResults };
  }
  for (let i = 0; i < steps.length; i++) {
    if (isAborted(p)) {
      finalizeRun(p, wf, runId, "cancelled", now, "Run cancelled", run.notTaken);
      return { runId, status: "cancelled", dryRun: false, stepResults };
    }
    const step = steps[i];
    if (step === undefined || skippedOnResume(p, step, i)) continue;
    const stop = settleStepOutcome(run, i, await executeWorkflowStep(p, runId, i, step, state));
    if (stop !== undefined) return { runId, status: stop, dryRun: false, stepResults };
  }
  finalizeRun(p, wf, runId, "done", now, null, run.notTaken);
  return { runId, status: "done", dryRun: false, stepResults };
}

/** Only `run` steps take overrides: nothing outside the hashed definition may change a write or a query. */
export function refuseOverridesOfNonRunSteps(
  paramsOverride: RunWorkflowExecutionParams["paramsOverride"],
  steps: readonly WorkflowStep[],
): void {
  if (paramsOverride === undefined) return;
  const fixed = new Set(nonRunStepLabels(steps));
  for (const key of Object.keys(paramsOverride)) {
    if (fixed.has(key)) {
      throw new Error(`paramsOverride may not name a write or query step ("${key}")`);
    }
  }
}

export async function runWorkflowExecution(
  p: RunWorkflowExecutionParams,
): Promise<RunWorkflowExecutionResult> {
  if (readIndexedUserVersion(p.db) < 9) {
    throw new Error("Workflow schema requires v9+");
  }
  const wf = getWorkflowByName(p.db, p.workflowName);
  if (wf === null) {
    throw new Error(`Unknown workflow: ${p.workflowName}`);
  }
  const steps = parseWorkflowSteps(wf.steps_json);
  refuseOverridesOfNonRunSteps(p.paramsOverride, steps);
  if (!p.dryRun && p.agent === undefined && needsModel(steps)) {
    throw new Error(WORKFLOW_NEEDS_MODEL_MESSAGE);
  }
  const runId = randomUUID();
  const now = Date.now();
  const paramsOverrideJson =
    p.paramsOverride === undefined ? null : JSON.stringify(p.paramsOverride);

  if (p.dryRun) {
    return executeDryRun(p, wf, steps, runId, now, paramsOverrideJson);
  }

  const sha256 = workflowStepsSha256(steps);
  // A resume is for the exact definition that blocked: the hash is re-checked here, after the
  // dispatcher's own check, so an edit between the two cannot slip a changed workflow through.
  if (p.resume !== undefined && p.resume.expectedSha256 !== sha256) {
    throw new Error(WORKFLOW_CHANGED_MESSAGE);
  }
  insertWorkflowRunRow(p.db, {
    id: runId,
    workflowId: wf.id,
    triggeredBy: p.triggeredBy,
    status: "running",
    startedAt: now,
    paramsOverrideJson,
    trigger: p.trigger ?? null,
    workflowSha256: sha256,
  });
  // The resumed execution is a NEW run; the blocked one is finished as abandoned, once the new row
  // exists (so a failure to start leaves the blocked run in place).
  if (p.resume !== undefined) abandonWorkflowRunRow(p.db, p.resume.runId, now);

  try {
    const out = await executeRealRunSteps(p, wf, steps, runId, now);
    return p.resume === undefined ? out : { ...out, resumedFrom: p.resume.runId };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    finalizeRun(p, wf, runId, "error", now, msg);
    throw err;
  }
}
