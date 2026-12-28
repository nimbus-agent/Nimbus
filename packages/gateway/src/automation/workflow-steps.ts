// packages/gateway/src/automation/workflow-steps.ts
// The steps of a saved workflow (Phase 10 SA2, spec § 4 item 2, § 5.4): the `run` prompts of old,
// plus two deterministic kinds that involve no model at all.
//
//   { "kind": "query", "label": "old-read-mail", "query": { ...closed form... } }
//   { "kind": "write", "tool": "gmail_thread_archive",
//     "input": { "threadId": { "from": "old-read-mail", "column": "metadata.threadId" } } }
//
// One parser serves `workflow.save` AND the run (the stored JSON is re-validated at every run, so
// the runner never trusts the store). A `run` row keeps its legacy leniency (a row with no `run`
// string is dropped, unknown keys are ignored) so a workflow saved before SA2 parses exactly as it
// did. A `query` or `write` row is STRICT: an unknown key is refused (a typo must not silently drop a
// constraint), a write may name only a wave 2 or 3 connector write row the model is not barred from
// by owner ruling, and a value may come only from a constant or from an EARLIER query step: a write
// can never read a `run` step's output, and a query's predicates are constants.
import { createHash } from "node:crypto";
import { canonicalJson } from "../util/canonical-json.ts";
import { isRecord } from "../util/json-object.ts";
import { onlyKeys, parseLabel, refuse, WorkflowStepsError } from "./workflow-step-base.ts";
import { parseReportRow, validateReportReferences } from "./workflow-step-report.ts";
import { parseGuard, validateGuards } from "./workflow-steps/guard-parser.ts";
import { parseQueryRow } from "./workflow-steps/query-parser.ts";
import type { RunWorkflowStep, WorkflowStep } from "./workflow-steps/types.ts";
import { parseWriteRow, validateReferences } from "./workflow-steps/write-parser.ts";

export type { EmbeddedReport, ReportValue, ReportWorkflowStep } from "./workflow-step-report.ts";
export {
  GUARD_OPS,
  MAX_GUARD_COMPARISONS,
  MAX_GUARDED_STEPS,
  MAX_STEPS_WITH_GUARD,
} from "./workflow-steps/guard-parser.ts";
export {
  isSelectableColumn,
  METADATA_KEY_PATTERN,
  parseDeclaredQuery,
  QUERY_LIMIT_MAX,
} from "./workflow-steps/query-parser.ts";
export type {
  DeclaredPredicate,
  DeclaredQuery,
  GuardOp,
  JsonValue,
  QueryWorkflowStep,
  RunWorkflowStep,
  WorkflowGuard,
  WorkflowStep,
  WriteValue,
  WriteWorkflowStep,
} from "./workflow-steps/types.ts";
export { WorkflowStepsError };

/**
 * A `run` row that carries the key `when` is STRICT whatever its value (a guarded step must never be
 * dropped or half-read by the legacy leniency): a missing or empty prompt, an unknown key or a bad
 * `when` refuses the whole workflow.
 */
function parseGuardedRunRow(rec: Record<string, unknown>, index: number): RunWorkflowStep {
  const where = `step ${String(index + 1)} (run)`;
  onlyKeys(rec, ["kind", "label", "run", "continueOnError", "continue_on_error", "when"], where);
  const run = typeof rec["run"] === "string" ? rec["run"].trim() : "";
  if (run === "") refuse(`${where}: a guarded run step needs a non-empty run prompt`);
  const step: RunWorkflowStep = { kind: "run", run };
  const label = parseLabel(rec, where, false);
  if (label !== undefined) step.label = label;
  if (rec["continueOnError"] === true || rec["continue_on_error"] === true) {
    step.continueOnError = true;
  }
  step.when = parseGuard(rec["when"], where);
  return step;
}

function parseRunRow(rec: Record<string, unknown>): RunWorkflowStep | null {
  const run = typeof rec["run"] === "string" ? rec["run"].trim() : "";
  if (run === "") return null;
  const label = typeof rec["label"] === "string" ? rec["label"].trim() : undefined;
  const continueOnError = rec["continueOnError"] === true || rec["continue_on_error"] === true;
  const step: RunWorkflowStep = { kind: "run", run };
  if (label !== undefined && label !== "") step.label = label;
  if (continueOnError) step.continueOnError = true;
  return step;
}

/**
 * Parses a workflow's `steps_json`. Legacy `run` rows keep their old leniency and old error text;
 * a `query` or `write` row is strict. Throws {@link WorkflowStepsError} for a strict violation, a
 * plain `Error` for the legacy failures (not JSON, not an array, nothing executable).
 */
export function parseWorkflowSteps(stepsJson: string): WorkflowStep[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stepsJson) as unknown;
  } catch {
    throw new Error("workflow steps_json is not valid JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new TypeError("workflow steps must be a JSON array");
  }
  const out: WorkflowStep[] = [];
  (parsed as unknown[]).forEach((row, index) => {
    if (!isRecord(row)) return;
    const kind = row["kind"];
    if (kind === undefined || kind === "run") {
      // A row with `when` is strict BEFORE the legacy null return, so a guarded step is never dropped.
      const step = Object.hasOwn(row, "when") ? parseGuardedRunRow(row, index) : parseRunRow(row);
      if (step !== null) out.push(step);
    } else if (kind === "query") {
      out.push(parseQueryRow(row, index));
    } else if (kind === "write") {
      out.push(parseWriteRow(row, index));
    } else if (kind === "report") {
      out.push(parseReportRow(row, index));
    } else {
      refuse(`step ${String(index + 1)}: kind must be run, query, write or report`);
    }
  });
  if (out.length === 0) {
    throw new Error("workflow has no executable steps (need objects with non-empty run string)");
  }
  validateReferences(out);
  validateReportReferences(out);
  validateGuards(out);
  return out;
}

/** The SHA-256 of the canonical JSON of the steps a run loaded (keys sorted, no whitespace). */
export function workflowStepsSha256(steps: readonly WorkflowStep[]): string {
  return createHash("sha256").update(canonicalJson(steps)).digest("hex");
}

/** The labels a run's `paramsOverride` may not name: every write and query step, defaults included. */
export function nonRunStepLabels(steps: readonly WorkflowStep[]): string[] {
  const out: string[] = [];
  steps.forEach((s, i) => {
    if (s.kind !== "run") out.push(s.label ?? `step-${String(i + 1)}`);
  });
  return out;
}

/** True when the workflow has a step that needs the model (a `run` prompt). */
export function needsModel(steps: readonly WorkflowStep[]): boolean {
  return steps.some((s) => s.kind === "run");
}

/**
 * What `workflow.save` refuses: a strict-kind (query / write / unknown kind) violation. Legacy
 * `run`-only JSON, including JSON the runner would later refuse, saves exactly as it did before.
 * Returns the refusal text, or `undefined` to save.
 */
export function stepsSaveRefusal(stepsJson: string): string | undefined {
  try {
    parseWorkflowSteps(stepsJson);
    return undefined;
  } catch (e) {
    return e instanceof WorkflowStepsError ? e.message : undefined;
  }
}
