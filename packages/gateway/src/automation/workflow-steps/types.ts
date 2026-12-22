/** The shapes of a parsed workflow step and what it can hold. */

import type { ReportValue, ReportWorkflowStep } from "../workflow-step-report.ts";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** One value of a write step's input: a constant, one id a query step selected, or a report's rendered text. */
export type WriteValue =
  | { readonly const: JsonValue }
  | { readonly from: string; readonly column: string }
  | ReportValue;

export type DeclaredPredicate =
  | { readonly metadata: string; readonly contains: string }
  | { readonly metadata: string; readonly notContains: string }
  | { readonly metadata: string; readonly equals: string | number | boolean }
  | { readonly olderThanDays: number }
  | { readonly newerThanDays: number };

/** Spec § 5.4's closed query form: not SQL and not a prompt. */
export type DeclaredQuery = {
  readonly service: string;
  readonly type: string;
  readonly where: readonly DeclaredPredicate[];
  /** `id`, `external_id` or `metadata.<key>`. */
  readonly select: string;
  readonly distinct: boolean;
  readonly limit: number;
};

/** The six comparison operators of a `when` guard (closed under negation). */
export type GuardOp = "gt" | "gte" | "lt" | "lte" | "eq" | "ne";

/**
 * One comparison of a `when` guard: the COUNT of values the named earlier `query` step produced in
 * this run, against an integer. A list of comparisons on a step means AND.
 */
export type WorkflowGuard = {
  readonly count: string;
  readonly op: GuardOp;
  readonly value: number;
};

export type RunWorkflowStep = {
  kind: "run";
  label?: string;
  run: string;
  continueOnError?: boolean;
  /** Absent (never `undefined`-valued) when the step has no guard, so an old workflow hashes as before. */
  when?: readonly WorkflowGuard[];
};

export type QueryWorkflowStep = { kind: "query"; label: string; query: DeclaredQuery };

export type WriteWorkflowStep = {
  kind: "write";
  label?: string;
  tool: string;
  input: Readonly<Record<string, WriteValue>>;
  continueOnError?: boolean;
  when?: readonly WorkflowGuard[];
};

export type WorkflowStep =
  | RunWorkflowStep
  | QueryWorkflowStep
  | WriteWorkflowStep
  | ReportWorkflowStep;
