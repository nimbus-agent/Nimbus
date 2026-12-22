/** Scores one version within the run's time budget: its suites, then its baseline. */

import type { EvalBaseline } from "../../../../registry-format/src/index.ts";
import {
  BASELINE_MIN_RUN_MS,
  BASELINE_ROLE_TIMEOUT_MS,
  baselineCandidate,
} from "../score-baseline.ts";
import { clip, duration, fail, ROLE_TIMEOUT_MS, SCORE_MIN_RUN_MS } from "../score-role.ts";
import { logStderr, scoreCandidate } from "./judge-candidate.ts";
import type {
  ScoreEntry,
  ScoreMode,
  ScoreRun,
  ScoresFile,
  SuiteEntry,
  VersionAt,
  VersionCandidate,
  VersionDeps,
} from "./types.ts";

/** What happens to a version with no baseline, by mode. */
const NO_BASELINE_TAIL: Record<ScoreMode, string> = {
  score: "it is signed without a baseline",
  check: "nothing is signed in this mode",
  "score-package": "scores.json holds no baseline for it",
};

/** What happens to a version whose baseline failed, by mode. */
const FAILED_BASELINE_TAIL: Record<ScoreMode, string> = {
  score: "the version is still signed",
  check: "nothing is signed in this mode",
  "score-package": "the result is recorded in scores.json",
};

/** Why `maintain add` will not take a package whose eval failed: `score-package`'s remedy. */
export const MAINTAIN_ADD_REMEDY =
  "`maintain add` refuses a package with eval suites until its entry in scores.json holds a score.";

/** When an unscored version is tried again: no state is kept across runs. */
const RETRY_NOTE =
  "it is scored again on the next sign run (a push to the default branch or a workflow_dispatch)";

/**
 * Why a failed version keeps coming back: `sign` never signs it, so it stays unsigned on the default
 * branch, and every sign run scores it again and spends budget on it until it scores or is removed.
 */
export const FAILED_REMEDY =
  "A version whose eval failed is not signed, so it is scored again on every sign run (a push to the default branch or a workflow_dispatch) until it scores or its directory is removed from the default branch; meanwhile each attempt spends time budget that later versions need.";

/** The entry of an evals candidate the run had no budget left for. */
const budgetSpent = (packageSha256: string, mode: ScoreMode): SuiteEntry => ({
  packageSha256,
  ...fail(
    "ERR_EVAL_BUDGET",
    mode === "score"
      ? `not scored this run: earlier evals spent the score job's time budget; ${RETRY_NOTE}`
      : "not scored: the run's time budget was spent",
  ),
});

/** The run budget left, in milliseconds; unbounded without a deadline. */
export const budgetLeft = (at: VersionAt, now: () => number): number =>
  at.deadline === undefined ? Number.POSITIVE_INFINITY : at.deadline - now();

/**
 * Run the baseline for one version within the budget. A baseline that could not be obtained (the
 * budget, a refusing sandbox, a gateway older than the flag) is one clipped warning and `undefined`,
 * and `noBaseline` hears why. A baseline that failed is returned and warned about too. The role's
 * own error text reaches the warning only, never `scores.json`.
 */
async function baselineWithinBudget(
  c: VersionCandidate,
  at: VersionAt,
  deps: VersionDeps,
): Promise<EvalBaseline | undefined> {
  const ref = `${c.verdict.id}@${c.verdict.version}`;
  const mode = at.mode ?? "score";
  const left = budgetLeft(at, deps.now);
  if (left < BASELINE_MIN_RUN_MS) {
    deps.io.annotate(
      "warning",
      `baseline check of ${ref} not run: under ${duration(BASELINE_MIN_RUN_MS)} of the score job's time budget left; ${NO_BASELINE_TAIL[mode]}`,
    );
    deps.noBaseline?.("ERR_EVAL_BUDGET");
    return undefined;
  }
  const r = await baselineCandidate(
    c,
    { gateway: at.gateway, work: at.work, timeoutMs: Math.min(BASELINE_ROLE_TIMEOUT_MS, left) },
    deps.runBaseline,
    (stderrTail) => logStderr(deps.io.log, `${ref} (baseline)`, stderrTail),
  );
  if ("error" in r) {
    deps.io.annotate(
      "warning",
      clip(
        `no baseline check for ${ref} (${r.error.code}): ${r.error.message}; ${NO_BASELINE_TAIL[mode]}`,
      ),
    );
    deps.noBaseline?.(r.error.code);
    return undefined;
  }
  if (!r.baseline.passed) {
    deps.io.annotate(
      "warning",
      clip(`baseline check of ${ref} failed: ${r.baseline.failure}; ${FAILED_BASELINE_TAIL[mode]}`),
    );
  }
  return r.baseline;
}

/**
 * Score one candidate's suites within the run's budget: the role gets its own deadline or what is
 * left, whichever is shorter; with under `SCORE_MIN_RUN_MS` left it does not run at all.
 */
function suiteWithinBudget(
  c: VersionCandidate,
  at: VersionAt,
  deps: VersionDeps,
): Promise<SuiteEntry> {
  const left = budgetLeft(at, deps.now);
  if (left < SCORE_MIN_RUN_MS) {
    return Promise.resolve(budgetSpent(c.verdict.packageSha256, at.mode ?? "score"));
  }
  return scoreCandidate(
    c,
    {
      gateway: at.gateway,
      work: at.work,
      ...(at.deadline !== undefined && { timeoutMs: Math.min(ROLE_TIMEOUT_MS, left) }),
    },
    deps.runRole,
    deps.io.log,
  );
}

/**
 * Everything the score job records for one validated version, in order: nothing for a starter pack
 * (it never runs); otherwise the baseline first, then the suite when the package has one. Returns
 * `undefined` when there is nothing to record (a starter pack, or a package without a suite whose
 * baseline was not obtained). Every role run spends the same budget. Never throws.
 */
export async function scoreVersion(
  c: VersionCandidate,
  at: VersionAt,
  deps: VersionDeps,
): Promise<ScoreEntry | undefined> {
  const { verdict } = c;
  if (verdict.starterPack) return undefined;
  const baseline = await baselineWithinBudget(c, at, deps);
  if (!verdict.hasEvals) {
    return baseline === undefined ? undefined : { packageSha256: verdict.packageSha256, baseline };
  }
  const suite = await suiteWithinBudget(c, at, deps);
  return baseline === undefined ? suite : { ...suite, baseline };
}

/** Score one version into `run`: its entry if any, and why it has no baseline or no entry. */
export async function recordVersion(
  run: ScoreRun,
  c: VersionCandidate,
  at: VersionAt,
  deps: VersionDeps,
): Promise<ScoreEntry | undefined> {
  const ref = `${c.verdict.id}@${c.verdict.version}`;
  if (c.verdict.starterPack) run.starterPacks.push(ref);
  const entry = await scoreVersion(c, at, {
    ...deps,
    noBaseline: (why) => run.noBaseline.set(ref, why),
  });
  if (entry !== undefined) run.scores[ref] = entry;
  return entry;
}

/** A run with nothing in it yet. Keys are `<id>@<version>`: a null prototype keeps them inert. */
export const emptyRun = (): ScoreRun => ({
  scores: Object.create(null) as ScoresFile,
  skipped: [],
  noBaseline: new Map(),
  starterPacks: [],
});
