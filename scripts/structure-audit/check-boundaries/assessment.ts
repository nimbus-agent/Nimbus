/** Turns a cruise result into violations, and into reasons the run could not have caught any. */

import { Glob } from "bun";
import type { CruiseResult, CruiseViolation, RuleSide } from "./cruise-result.ts";

/**
 * Non-test TypeScript sources the cruise MUST have read: the workspaces whose boundaries the rules
 * exist to protect. Test files are excluded because `.dependency-cruiser.cjs` excludes them by
 * design (a test may cross a boundary, e.g. `packages/cli/src/commands/query.test.ts`), and
 * `__fixtures__` because it holds sample inputs, not source. Widen this deliberately, never narrow it
 * to make the guard pass.
 */
export const REQUIRED_SOURCES_GLOB = "packages/{gateway,cli,registry-format,ui}/src/**/*.{ts,tsx}";
const NOT_REQUIRED = /\.test\.tsx?$|\/__fixtures__\//;

/**
 * Floor on resolved in-repo dependencies per cruised module. Every full CI cruise from 2026-08 to
 * 2026-10 measured 2.2-2.4 (1,463 modules and 3,476 dependencies on 2026-10-04). An import graph
 * whose average module imports less than one in-repo module has lost its edges, not its coupling.
 */
export const MIN_EDGES_PER_MODULE = 1;

const SAMPLE = 5;

export interface BoundariesAssessment {
  /** Error-severity rule violations: code that crosses a boundary. */
  readonly violations: readonly string[];
  /** Non-error violations, reported but not failing (dependency-cruiser's own exit semantics). */
  readonly warnings: readonly string[];
  /** Why the cruise cannot be trusted to have checked anything. The gate itself is broken. */
  readonly inert: readonly string[];
  /** One line of counts, printed on success and on failure alike. */
  readonly summary: string;
}

/**
 * Every source file the cruise is required to have read, repo-relative with forward slashes (the
 * form dependency-cruiser reports `modules[].source` in, on every OS), sorted.
 */
export function requiredSourceFiles(repoRoot: string): string[] {
  const out: string[] = [];
  for (const hit of new Glob(REQUIRED_SOURCES_GLOB).scanSync({ cwd: repoRoot })) {
    const file = hit.replaceAll("\\", "/");
    if (!NOT_REQUIRED.test(file)) out.push(file);
  }
  return out.sort();
}

function sideMatches(side: RuleSide, source: string): boolean {
  if (side.path !== null && !new RegExp(side.path).test(source)) return false;
  return side.pathNot === null || !new RegExp(side.pathNot).test(source);
}

function sample(items: readonly string[]): string {
  const head = items.slice(0, SAMPLE).join(", ");
  return items.length > SAMPLE ? `${head}, ...` : head;
}

/** One violation, as the lines this audit prints for it. */
export function formatViolation(v: CruiseViolation, comment: string | null): string {
  const path = v.cycle.length > 0 ? [v.from, ...v.cycle] : [v.from, v.to];
  const head = `  ${v.severity} ${v.ruleName}: ${path.join(" → ")}`;
  return comment === null ? head : `${head}\n      ${comment}`;
}

function inertReasons(result: CruiseResult, required: readonly string[], edges: number): string[] {
  const inert: string[] = [];
  for (const issue of result.environmentIssues) {
    const description = issue.description.replaceAll(/\s+/g, " ").trim();
    inert.push(`dependency-cruiser reported '${issue.name}': ${description}`);
  }
  if (result.typescript === null) {
    inert.push(
      "dependency-cruiser found no usable TypeScript compiler, so it skipped every .ts/.tsx file. " +
        "check-boundaries.ts spawns it under dependency-cruiser-ts6-preload.ts, which supplies " +
        "the root `typescript-compiler-api` alias. Check that the alias is installed and is a " +
        "version dependency-cruiser supports.",
    );
  }

  const cruised = new Set(result.modules.map((m) => m.source));
  if (required.length === 0) {
    inert.push(
      `found no source files matching ${REQUIRED_SOURCES_GLOB}. The coverage check has nothing ` +
        "to compare against, which proves nothing. Run the audit from the repository root.",
    );
  }
  const missing = required.filter((file) => !cruised.has(file));
  if (missing.length > 0) {
    inert.push(
      `${missing.length} of ${required.length} required source files (${REQUIRED_SOURCES_GLOB}, ` +
        `non-test) were never cruised, so no rule could fire on them: ${sample(missing)}`,
    );
  }

  const floor = result.modules.length * MIN_EDGES_PER_MODULE;
  if (edges < floor) {
    inert.push(
      `only ${edges} resolved dependencies across ${result.modules.length} modules (floor: ` +
        `${MIN_EDGES_PER_MODULE} per module; full cruises measure ~2.3). Under includeOnly an ` +
        "unresolvable import is dropped rather than reported, so a resolver failure looks like this.",
    );
  }

  if (result.rules.length === 0) {
    inert.push(
      "the cruise loaded no forbidden rules, so nothing could fail. Check that " +
        "`.dependency-cruiser.cjs` still exports a `forbidden` array.",
    );
  }
  // Liveness is judged only on an otherwise complete cruise. On an empty one, every path-scoped
  // rule looks dead, and "delete the rule" would be exactly the wrong advice. The reasons above
  // are the cause, and that is what gets reported.
  if (inert.length > 0) return inert;
  for (const rule of result.rules) {
    for (const [label, side] of [
      ["from", rule.from],
      ["to", rule.to],
    ] as const) {
      if (side.path === null) continue;
      if (result.modules.some((m) => sideMatches(side, m.source))) continue;
      const not = side.pathNot === null ? "" : ` (minus pathNot /${side.pathNot}/)`;
      inert.push(
        `rule '${rule.name}' can never fire: no cruised module matches its ${label}.path ` +
          `/${side.path}/${not}. Fix the path, or delete a rule whose subject no longer exists.`,
      );
    }
  }
  return inert;
}

/** Judge one cruise: its rule violations, and every reason it cannot be trusted. */
export function assessCruise(
  result: CruiseResult,
  required: readonly string[],
): BoundariesAssessment {
  const comments = new Map(result.rules.map((r) => [r.name, r.comment]));
  const formatted = (v: CruiseViolation) => formatViolation(v, comments.get(v.ruleName) ?? null);
  const edges = result.modules.reduce(
    (n, m) => n + m.dependencies.filter((d) => !d.couldNotResolve).length,
    0,
  );
  const covered = required.filter((f) => result.modules.some((m) => m.source === f)).length;
  return {
    violations: result.violations.filter((v) => v.severity === "error").map(formatted),
    warnings: result.violations.filter((v) => v.severity !== "error").map(formatted),
    inert: inertReasons(result, required, edges),
    summary:
      `${result.modules.length} modules, ${edges} dependencies cruised with ` +
      `${result.typescript ?? "NO TypeScript compiler"}; ${covered}/${required.length} required ` +
      `sources covered; ${result.rules.length} rules`,
  };
}
