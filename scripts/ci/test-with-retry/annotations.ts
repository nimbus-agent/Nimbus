/** The workflow annotations and the step summary that say what failed and what a retry masked. */

import type { FailingCase } from "./junit.ts";
import type { RetryPlan } from "./retry-plan.ts";

export interface AttemptResult {
  readonly code: number;
  readonly cases: readonly FailingCase[] | undefined;
}

export interface Outcome {
  readonly label: string;
  readonly attempt1: AttemptResult;
  /** Undefined when attempt 1 passed and nothing was retried. */
  readonly plan: RetryPlan | undefined;
  readonly final: AttemptResult | undefined;
}

const MAX_PER_KIND = 10;

// ── Annotations + summary ─────────────────────────────────────────────────────────────────────

function escapeData(s: string): string {
  return s.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

function escapeProperty(s: string): string {
  return escapeData(s).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

function command(
  kind: "warning" | "error",
  props: ReadonlyArray<readonly [string, string | undefined]>,
  message: string,
): string {
  const p = props
    .filter((e): e is readonly [string, string] => e[1] !== undefined)
    .map(([k, v]) => `${k}=${escapeProperty(v)}`)
    .join(",");
  return `::${kind}${p === "" ? "" : ` ${p}`}::${escapeData(message)}`;
}

function caseCommand(kind: "warning" | "error", title: string, c: FailingCase): string {
  const line = c.line === undefined ? undefined : String(c.line);
  return command(
    kind,
    [
      ["file", c.file],
      ["line", line],
      ["title", title],
    ],
    `${c.name} (${c.type})`,
  );
}

function plural(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? "" : "s"}`;
}

export function describeAttempt(a: AttemptResult): string {
  if (a.cases !== undefined && a.cases.length > 0) {
    const files = new Set(a.cases.map((c) => c.file)).size;
    return `failed ${plural(a.cases.length, "test")} in ${plural(files, "file")}`;
  }
  return `exited ${String(a.code)} with no failing test named`;
}

export function describePlan(plan: RetryPlan): string {
  return plan.kind === "targeted"
    ? `a re-run of only those ${plural(plan.files.length, "file")}`
    : `a full re-run (${plan.reason})`;
}

const caseKey = (c: FailingCase): string => `${c.file}\u0000${c.name}`;

/** At most 10 warnings and 10 errors, the retry summary first. Empty when nothing was retried. */
export function annotationLines(o: Outcome): string[] {
  if (o.plan === undefined || o.final === undefined) return [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const passed = o.final.code === 0;
  warnings.push(
    command(
      "warning",
      [["title", passed ? "Retry masked a failure" : "Retry did not help"]],
      `${o.label}: attempt 1 ${describeAttempt(o.attempt1)}; ${describePlan(o.plan)} ${
        passed ? "passed" : `failed too (exit ${String(o.final.code)})`
      }.`,
    ),
  );
  // A test is flaky only if the retry's report shows it passed. A retry that left no report (killed
  // by the cap, crashed) shows nothing, and naming its attempt-1 failures "Flaky test" would claim
  // otherwise — the nightly flaky-tests report counts exactly these annotations.
  if (o.final.cases !== undefined) {
    const stillFailing = new Set(o.final.cases.map(caseKey));
    for (const c of o.attempt1.cases ?? []) {
      if (!stillFailing.has(caseKey(c))) warnings.push(caseCommand("warning", "Flaky test", c));
    }
  }
  if (!passed) {
    const finalCases = o.final.cases ?? [];
    if (finalCases.length === 0) {
      errors.push(
        command(
          "error",
          [["title", "Test run failed"]],
          `${o.label}: exit ${String(o.final.code)} with no failing test named — a timeout, crash or hang; see the log above.`,
        ),
      );
    }
    for (const c of finalCases) errors.push(caseCommand("error", "Test failed", c));
  }
  return [...warnings.slice(0, MAX_PER_KIND), ...errors.slice(0, MAX_PER_KIND)];
}

/** The step-summary block for a run that needed a retry; empty otherwise. */
export function summaryMarkdown(o: Outcome): string {
  if (o.plan === undefined || o.final === undefined) return "";
  const result = o.final.code === 0 ? "passed" : `failed (exit \`${String(o.final.code)}\`)`;
  const lines = [
    `### ⚠ ${o.label} needed a retry`,
    "",
    `Attempt 1 exited \`${String(o.attempt1.code)}\` — ${describeAttempt(o.attempt1)}. Retry: ${describePlan(o.plan)}. Result: **${result}**.`,
    "",
  ];
  const cases = o.attempt1.cases ?? [];
  if (cases.length > 0) {
    lines.push(
      `<details><summary>Attempt 1 failing tests (${String(cases.length)})</summary>`,
      "",
      "```text",
      ...cases.map((c) => `${c.file} > ${c.name} [${c.type}]`),
      "```",
      "",
      "</details>",
      "",
    );
  }
  return `${lines.join("\n")}\n`;
}
