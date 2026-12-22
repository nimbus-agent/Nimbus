#!/usr/bin/env bun

/**
 * audit:boundaries — runs dependency-cruiser's D1/D2/D3 rules (`.dependency-cruiser.cjs`: no
 * cross-package source imports, no cycles, PAL isolation), and refuses to report a pass that the
 * cruise could not have earned.
 *
 * WHY A WRAPPER. From TypeScript 7's arrival (#1049, 2026-08-05) to 2026-10-05, the bare
 * `bunx dependency-cruiser ... packages` this replaces was INERT on a coin flip. dependency-cruiser
 * 18.5.0 parses TypeScript only through `typescript` `>=2.0.0 <7.0.0`. Whether it found one
 * depended on which version Bun's isolated linker happened to link at
 * `node_modules/.bun/node_modules/typescript`, and that choice differs between installs of the SAME
 * lockfile (see `dependency-cruiser-ts6-preload.ts` for the resolution walk). When it found 7, it
 * skipped every `.ts`/`.tsx` file and printed "no dependency violations found (1 modules, 0
 * dependencies cruised)". The one module was `packages/docs/astro.config.mjs`. It exited 0, so the
 * gate read green while enforcing nothing. In CI it ran inert on 19 of the 33 first `main` runs
 * after a lockfile change; the other 14 cruised ~1,450 modules. A first run misses the node_modules
 * cache (keyed on `bun.lock`), so every job in it installs, and draws, on its own. Later runs
 * restore whichever job's tree was saved first: 693f62ba's structure job drew 7 and ran inert, and
 * 7a4feb5e, on the same lockfile, restored another job's tree and cruised 1,448 modules. So 19 of
 * 33 is a rate of fresh installs, not the share of all `main` runs that were inert, which was never
 * measured.
 *
 * WHAT THIS DOES.
 *   1. Pins the compiler. The CLI is spawned under `dependency-cruiser-ts6-preload.ts`, which hands
 *      dependency-cruiser the TypeScript 6 the root `typescript-compiler-api` alias pins. The
 *      install no longer decides whether the gate runs.
 *   2. Reads the verdict from the JSON, not the exit code. In `--output-type json` mode
 *      dependency-cruiser exits 0 even when it finds error-severity violations (measured), so the
 *      verdict is computed here from `summary.violations`.
 *   3. Guards the guard. A cruise that did not check the code it guards FAILS, naming why. The
 *      checks are deliberately structural rather than tuned to today's counts:
 *        - dependency-cruiser's own environment diagnosis (`summary.environment.issues`, e.g.
 *          `missing-typescript-transpiler`) is fatal, as is a run with no usable TypeScript
 *          compiler at all;
 *        - COVERAGE: every non-test `.ts`/`.tsx` file under `packages/{gateway,cli,registry-format,ui}/src` must
 *          be a cruised module. Those three workspaces are what the D1/D3 rules govern, and they
 *          are ~97% of the graph. The set is enumerated from the filesystem, NOT from the config
 *          under test, so a config change that narrows the scope fails here too. It is also not
 *          read from `git ls-files`, because `verify:docker` streams the tree in without `.git`.
 *        - EDGES: on average every cruised module must import at least one other
 *          (`MIN_EDGES_PER_MODULE`). Under `includeOnly`, an import dependency-cruiser cannot
 *          resolve is DROPPED from the output rather than reported (measured), so a resolution
 *          failure leaves every module present and every edge gone;
 *        - LIVENESS: every forbidden rule's `from.path` / `to.path` (minus its `pathNot`) must
 *          match at least one cruised module. A rule whose subjects no longer exist can never
 *          fire. That is how `mcp-connectors-only-import-sdk` sat dead after the connectors left
 *          the repository on 2026-08-27. Liveness is judged only once every other check passes,
 *          because on an empty cruise every scoped rule merely LOOKS dead.
 *   4. Decides in ONE place. `decide` turns a run into every printed line and the exit code CI
 *      reads; the `import.meta.main` block only prints those lines and exits with that code. The
 *      tests drive `decide`, `auditBoundaries`, and the real script itself to both exit codes.
 *
 * STATED BOUND. The edge floor catches edges disappearing WHOLESALE, not partially. A resolver
 * regression that loses one import kind in ten would pass it. Coverage and liveness are exact.
 */

import { assessCruise, requiredSourceFiles } from "./check-boundaries/assessment.ts";
import {
  type CruiseInvocation,
  type CruiseRun,
  repoInvocation,
  runCruise,
} from "./check-boundaries/cruise-runner.ts";
import { REPO_ROOT } from "./lib.ts";

export {
  assessCruise,
  type BoundariesAssessment,
  formatViolation,
  MIN_EDGES_PER_MODULE,
  REQUIRED_SOURCES_GLOB,
  requiredSourceFiles,
} from "./check-boundaries/assessment.ts";
export {
  type CruiseDependency,
  type CruiseModule,
  CruiseOutputError,
  type CruiseResult,
  type CruiseViolation,
  type EnvironmentIssue,
  type ForbiddenRule,
  parseCruiseResult,
  type RuleSide,
} from "./check-boundaries/cruise-result.ts";
export {
  type CruiseInvocation,
  type CruiseRun,
  cruiseArgv,
  dependencyCruiserBin,
  PRELOAD_PATH,
  repoInvocation,
  runCruise,
} from "./check-boundaries/cruise-runner.ts";

/** What the gate prints, in order, and the exit code CI reads. */
export interface AuditOutcome {
  readonly exitCode: 0 | 1;
  /** The one `OK` line, on a pass. Empty on a failure. */
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}

/**
 * The gate's verdict on one cruise run: every line it prints and the exit code CI reads. This is
 * the only place that code is decided. A run that produced no result fails, as does any
 * error-severity violation and any reason the cruise is inert; only a pass prints `OK`.
 */
export function decide(run: CruiseRun, required: readonly string[]): AuditOutcome {
  if (!run.ok) return { exitCode: 1, stdout: [], stderr: [`audit:boundaries: ${run.error}`] };
  const verdict = assessCruise(run.result, required);
  const stderr = run.stderr === "" ? [] : [run.stderr];
  stderr.push(...verdict.warnings);
  if (verdict.violations.length > 0) {
    stderr.push(
      `audit:boundaries: ${verdict.violations.length} boundary violation(s):`,
      ...verdict.violations,
    );
  }
  if (verdict.inert.length > 0) {
    stderr.push(
      "audit:boundaries: the cruise did not check the code it guards, so it cannot pass:",
      ...verdict.inert.map((reason) => `  - ${reason}`),
    );
  }
  if (verdict.violations.length > 0 || verdict.inert.length > 0) {
    stderr.push(`audit:boundaries: ${verdict.summary}`);
    return { exitCode: 1, stdout: [], stderr };
  }
  return { exitCode: 0, stdout: [`audit:boundaries: OK (${verdict.summary})`], stderr };
}

/** One cruise of a checkout: `runCruise` in production, a stand-in in tests. */
export type Cruise = (repoRoot: string, invocation: CruiseInvocation) => CruiseRun;

/**
 * The whole gate for one checkout: cruise it, then judge the cruise against the sources enumerated
 * from that same checkout.
 */
export function auditBoundaries(repoRoot: string, cruise: Cruise = runCruise): AuditOutcome {
  return decide(cruise(repoRoot, repoInvocation(repoRoot)), requiredSourceFiles(repoRoot));
}

// Prints and exits, nothing more: every decision is in `decide`. The test file runs this script
// for real, with a canned cruise, to both exit codes.
if (import.meta.main) {
  const outcome = auditBoundaries(REPO_ROOT);
  for (const line of outcome.stderr) console.error(line);
  for (const line of outcome.stdout) console.log(line);
  process.exit(outcome.exitCode);
}
