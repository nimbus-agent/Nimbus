/** A write row: which connector write a workflow may name, and where each input value may come from. */

import { connectorWriteRowByToolId } from "../../connectors/connector-write-registry.ts";
import { MODEL_NEVER_OFFERED_TOOL_IDS } from "../../connectors/connector-writes/model-offerable.ts";
import { isRecord } from "../../util/json-object.ts";
import { onlyKeys, parseLabel, refuse } from "../workflow-step-base.ts";
import { parseReportValue } from "../workflow-step-report.ts";
import { parseGuard } from "./guard-parser.ts";
import type { JsonValue, WorkflowStep, WriteValue, WriteWorkflowStep } from "./types.ts";

const MAX_INPUT_FIELDS = 32;
const MAX_CONST_BYTES = 8192;
const MAX_JSON_DEPTH = 6;
const FIELD_KEY_PATTERN = /^[A-Za-z]\w{0,63}$/;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function checkJsonConst(v: unknown, depth: number, where: string): JsonValue {
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) refuse(`${where}: a constant number must be finite`);
    return v;
  }
  if (depth >= MAX_JSON_DEPTH) refuse(`${where}: a constant is nested too deeply`);
  if (Array.isArray(v)) return v.map((x) => checkJsonConst(x, depth + 1, where));
  if (isRecord(v)) {
    const out: Record<string, JsonValue> = {};
    for (const [k, x] of Object.entries(v)) {
      if (FORBIDDEN_KEYS.has(k)) refuse(`${where}: a constant may not hold the key "${k}"`);
      out[k] = checkJsonConst(x, depth + 1, where);
    }
    return out;
  }
  return refuse(`${where}: a constant must be JSON`);
}

function parseWriteValue(field: string, raw: unknown, where: string): WriteValue {
  if (!isRecord(raw)) {
    refuse(
      `${where}: input.${field} must be { "const": ... } or { "from": <query label>, "column": ... }`,
    );
  }
  if (Object.hasOwn(raw, "const")) {
    onlyKeys(raw, ["const"], `${where} input.${field}`);
    const value = checkJsonConst(raw["const"], 0, `${where} input.${field}`);
    if (JSON.stringify(value).length > MAX_CONST_BYTES) {
      refuse(`${where}: input.${field} constant is larger than ${String(MAX_CONST_BYTES)} bytes`);
    }
    return { const: value };
  }
  if (Object.hasOwn(raw, "report")) return parseReportValue(field, raw, where);
  onlyKeys(raw, ["from", "column"], `${where} input.${field}`);
  const from = raw["from"];
  const column = raw["column"];
  if (typeof from !== "string" || from === "" || typeof column !== "string" || column === "") {
    refuse(`${where}: input.${field} needs a from (a query label) and a column`);
  }
  return { from, column };
}

export function parseWriteRow(rec: Record<string, unknown>, index: number): WriteWorkflowStep {
  const where = `step ${String(index + 1)} (write)`;
  onlyKeys(
    rec,
    ["kind", "label", "tool", "input", "continueOnError", "continue_on_error", "when"],
    where,
  );
  const tool = rec["tool"];
  if (typeof tool !== "string" || tool === "")
    refuse(`${where}: tool must be a connector write tool id`);
  refuseIneligibleWrite(tool, where);
  const rawInput = rec["input"];
  if (!isRecord(rawInput)) refuse(`${where}: input must be an object`);
  const fields = Object.keys(rawInput);
  if (fields.length > MAX_INPUT_FIELDS) {
    refuse(`${where}: input has more than ${String(MAX_INPUT_FIELDS)} fields`);
  }
  const input: Record<string, WriteValue> = {};
  for (const field of fields) {
    if (!FIELD_KEY_PATTERN.test(field) || FORBIDDEN_KEYS.has(field)) {
      refuse(`${where}: "${field}" is not a plain input field name`);
    }
    input[field] = parseWriteValue(field, rawInput[field], where);
  }
  const label = parseLabel(rec, where, false);
  const step: WriteWorkflowStep = { kind: "write", tool, input };
  if (label !== undefined) step.label = label;
  if (rec["continueOnError"] === true || rec["continue_on_error"] === true)
    step.continueOnError = true;
  if (Object.hasOwn(rec, "when")) step.when = parseGuard(rec["when"], where);
  return step;
}

/**
 * A workflow write may name only a connector write the gateway classifies as wave 2 or 3 that is
 * not barred from the model by owner ruling (no mail send), is not bound to a prepare step and
 * carries no row-level refusal. A wave 4 write stays owner-typed on its own doors.
 */
function refuseIneligibleWrite(tool: string, where: string): void {
  const row = connectorWriteRowByToolId(tool);
  if (row === undefined) refuse(`${where}: "${tool}" is not a connector write tool`);
  if (row.wave !== 2 && row.wave !== 3) {
    refuse(
      `${where}: "${tool}" is a wave ${String(row.wave)} write; a workflow runs only wave 2 or 3 writes`,
    );
  }
  if (MODEL_NEVER_OFFERED_TOOL_IDS.has(tool)) {
    refuse(`${where}: "${tool}" is never run by an automatic step`);
  }
  if (row.bound !== undefined || row.refuse !== undefined) {
    refuse(`${where}: "${tool}" cannot run as a workflow step`);
  }
}

/** The `from` references of a write step: its distinct query labels and columns. */
function referencesOf(step: WriteWorkflowStep): { label: string; column: string }[] {
  const out: { label: string; column: string }[] = [];
  for (const v of Object.values(step.input)) {
    if ("from" in v) out.push({ label: v.from, column: v.column });
  }
  return out;
}

/** Cross-step rules: references name an EARLIER query, one query per write, labels do not collide. */
export function validateReferences(steps: readonly WorkflowStep[]): void {
  const queryAt = new Map<string, number>();
  const labelAt = new Map<string, number>();
  steps.forEach((s, i) => {
    const label = s.label ?? `step-${String(i + 1)}`;
    if (s.kind === "query") {
      if (queryAt.has(label) || labelAt.has(label))
        refuse(`step ${String(i + 1)}: label "${label}" is already used`);
      queryAt.set(label, i);
    } else if (queryAt.has(label)) {
      refuse(`step ${String(i + 1)}: label "${label}" is a query step's label`);
    }
    labelAt.set(label, i);
  });
  steps.forEach((s, i) => {
    if (s.kind !== "write") return;
    const refs = referencesOf(s);
    for (const r of refs) {
      const at = queryAt.get(r.label);
      if (at === undefined || at >= i) {
        const named = labelAt.get(r.label);
        const why =
          named !== undefined && steps[named]?.kind === "run"
            ? "a write step can never read a run step"
            : "it must name an earlier query step";
        refuse(`step ${String(i + 1)} (write): from "${r.label}": ${why}`);
      }
      const q = steps[at];
      if (q?.kind !== "query" || q.query.select !== r.column) {
        refuse(
          `step ${String(i + 1)} (write): column "${r.column}" is not what query "${r.label}" selects`,
        );
      }
    }
    if (new Set(refs.map((r) => r.label)).size > 1) {
      refuse(`step ${String(i + 1)} (write): a write may read from only one query step`);
    }
  });
}
