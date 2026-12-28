/** The `when` of a step: how it is parsed, and the rules a guard has to pass across the steps. */

import { isRecord } from "../../util/json-object.ts";
import { onlyKeys, refuse } from "../workflow-step-base.ts";
import type { GuardOp, WorkflowGuard, WorkflowStep } from "./types.ts";

/** A `when` is one comparison or a list of at most this many (AND). */
export const MAX_GUARD_COMPARISONS = 4;
/** A workflow that uses `when` has at most this many steps (a workflow without one has no cap). */
export const MAX_STEPS_WITH_GUARD = 100;
export const MAX_GUARDED_STEPS = 50;
export const GUARD_OPS: readonly GuardOp[] = ["gt", "gte", "lt", "lte", "eq", "ne"];

/** The `when` of a row: one comparison object or a non-empty list of at most four (AND). */
export function parseGuard(raw: unknown, where: string): readonly WorkflowGuard[] {
  const list: unknown[] = Array.isArray(raw) ? raw : [raw];
  if (list.length === 0 || list.length > MAX_GUARD_COMPARISONS) {
    refuse(
      `${where}: when must be one comparison or a list of 1 to ${String(MAX_GUARD_COMPARISONS)}`,
    );
  }
  return list.map((c, i) => {
    const at = `${where} when[${String(i)}]`;
    if (!isRecord(c)) {
      refuse(`${at}: a comparison must be an object { count, <operator>: <integer> }`);
    }
    const ops = GUARD_OPS.filter((o) => Object.hasOwn(c, o));
    if (ops.length !== 1) refuse(`${at}: exactly one of gt, gte, lt, lte, eq or ne is required`);
    const op = ops[0] as GuardOp;
    onlyKeys(c, ["count", op], at);
    const count = c["count"];
    if (typeof count !== "string" || count === "") refuse(`${at}: count must name a query step`);
    const value = c[op];
    if (typeof value !== "number" || !Number.isInteger(value)) {
      refuse(`${at}: ${op} must be an integer`);
    }
    return { count, op, value };
  });
}

/** The matrix of D1: a comparison against a query with limit `limit` must be satisfiable and not trivial. */
function refuseTrivialGuard(g: WorkflowGuard, limit: number, where: string): void {
  if (g.value < 0 || g.value >= limit) {
    refuse(
      `${where}: ${g.op} ${String(g.value)} is out of range (the operand must be 0 to ${String(limit - 1)}, one below the limit of query "${g.count}")`,
    );
  }
  if (g.op === "gte" && g.value === 0) refuse(`${where}: gte 0 is always true`);
  if (g.op === "lt" && g.value === 0) refuse(`${where}: lt 0 can never be true`);
}

/**
 * Guard rules (D5): a `when` names an EARLIER `query` step only (never a run or write step, so the
 * model can never influence which write runs), every comparison passes the matrix, and the step
 * caps hold. The caps apply only to a workflow that uses `when`, so no older workflow can start
 * failing.
 */
export function validateGuards(steps: readonly WorkflowStep[]): void {
  const queryAt = new Map<string, number>();
  const labelAt = new Map<string, number>();
  steps.forEach((s, i) => {
    labelAt.set(s.label ?? `step-${String(i + 1)}`, i);
    if (s.kind === "query") queryAt.set(s.label, i);
  });
  let guarded = 0;
  steps.forEach((s, i) => {
    if (s.kind === "query" || s.kind === "report" || s.when === undefined) return;
    guarded++;
    const where = `step ${String(i + 1)} (${s.kind})`;
    for (const g of s.when) {
      const at = queryAt.get(g.count);
      if (at === undefined || at >= i) {
        const named = labelAt.get(g.count);
        const why =
          named !== undefined && steps[named]?.kind !== "query"
            ? "a condition can never read a run or write step"
            : "it must name an earlier query step";
        refuse(`${where}: when count "${g.count}": ${why}`);
      }
      const q = steps[at];
      if (q?.kind === "query") refuseTrivialGuard(g, q.query.limit, where);
    }
  });
  if (guarded === 0) return;
  if (steps.length > MAX_STEPS_WITH_GUARD) {
    refuse(`a workflow that uses when has at most ${String(MAX_STEPS_WITH_GUARD)} steps`);
  }
  if (guarded > MAX_GUARDED_STEPS) {
    refuse(`a workflow has at most ${String(MAX_GUARDED_STEPS)} steps with a when`);
  }
}
