/**
 * `mode: score` — runs each new extension version's code in the sandbox (eval spec § 4.6, ruling R8).
 *
 * Extension code is untrusted, so it runs ONLY here: a job with no secrets, no environment and a
 * read-only token, never the job that holds the registry root key. Every unsigned candidate that
 * `sign` would consider (validated exactly as `sign` validates it, `candidates.ts`) and that is not
 * a starter pack gets a baseline run: its server is started to list its tools (`score-baseline.ts`).
 * One whose package also holds an eval suite (`PublishVerdict.hasEvals`) then gets a suite run. Each
 * run unpacks the package again with the same safe extractor into a directory this mode owns, and
 * runs the gateway's `__nimbus-eval` role, which confines the extension in the platform sandbox with
 * no network, over it.
 *
 * The role's ONE stdout document is validated with registry-format's validators and must name the
 * candidate's own `<id>@<version>`. For a suite run, anything else (a timeout, stdout past 8 MiB, a
 * non-zero exit, garbage) is an error entry, never a partial score; for a baseline run it is no
 * baseline and a warning. `scores.json` is always written, `{}` when nothing was recorded, through a
 * temp sibling and a rename. `sign` reads it as untrusted input bound to each candidate's
 * `packageSha256`.
 *
 * The whole run has one time budget (`SCORE_RUN_BUDGET_MS`): every role run, baseline or suite, gets
 * its own deadline or what is left of the budget, whichever is shorter. Under two minutes left, no
 * baseline starts; once under a minute is left, every further evals candidate is an
 * `ERR_EVAL_BUDGET` entry without running. Hanging suites,
 * which a publisher can merge on purpose, therefore cannot turn the job red; a red score job would
 * skip the whole sign run, trust requests (takedowns, key revocations) included. The relief is per
 * run only: no state is kept across runs, and `sign` never signs a version whose eval failed, so
 * every sign run scores that version again, spending its budget, until it scores or is removed.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir as osTmpdir } from "node:os";
import { join } from "node:path";
import {
  type RegistryExtensionEntry,
  validatePublish,
} from "../../../registry-format/src/index.ts";
import {
  addVersion,
  admitStatements,
  assertSignedIntact,
  extensionDirs,
  validateUnsigned,
} from "./candidates.ts";
import * as gitTree from "./git-tree.ts";
import { CONFIG_FILE, PAGES_BRANCH, readConfigAt, readVerifiedIndex } from "./registry-state.ts";
import { GHA_IO } from "./report.ts";
import { assertGateway } from "./score/judge-candidate.ts";
import { reportScores } from "./score/report-scores.ts";
import { emptyRun, recordVersion } from "./score/score-version.ts";
import type { ScoreDeps, ScoreOptions, ScoreRun, ScoresFile } from "./score/types.ts";
import { writeFileAtomic } from "./score/write-atomic.ts";
import { baselineRoleRunner } from "./score-baseline.ts";
import { roleRunner, SCORE_RUN_BUDGET_MS } from "./score-role.ts";

export { assertGateway, judgeRoleRun, scoreCandidate } from "./score/judge-candidate.ts";
export { reportScores } from "./score/report-scores.ts";
export { budgetLeft, emptyRun, recordVersion, scoreVersion } from "./score/score-version.ts";
export type {
  ScoreDeps,
  ScoreEntry,
  ScoreMode,
  ScoreOptions,
  ScoreRun,
  ScoresFile,
  SuiteEntry,
} from "./score/types.ts";
export { writeFileAtomic } from "./score/write-atomic.ts";

const SHARED: ScoreDeps = {
  validate: validatePublish,
  git: gitTree,
  io: GHA_IO,
  tmpdir: osTmpdir,
  runRole: roleRunner(),
  runBaseline: baselineRoleRunner(),
  now: Date.now,
};

/** Validate every unsigned candidate as `sign` does and record what each one gets. */
async function scoreAll(
  opts: ScoreOptions & { defaultBranch: string },
  deps: ScoreDeps,
  work: string,
  deadline: number,
): Promise<ScoreRun> {
  const { git } = deps;
  const cwd = opts.workspace;
  const mainRef = `origin/${opts.defaultBranch}`;
  git.fetchRefs([opts.defaultBranch, PAGES_BRANCH], { cwd });
  const index = await readVerifiedIndex(git, cwd);
  const config = readConfigAt(git, mainRef, cwd);
  if (config === undefined) {
    throw new Error(`refusing to score: ${opts.defaultBranch} has no ${CONFIG_FILE}`);
  }
  const { dirs, paths } = extensionDirs(git, mainRef, cwd);
  const signedDirs = assertSignedIntact(git, index, mainRef, paths, cwd, "score");
  const run = emptyRun();
  const admission = admitStatements(git, index, mainRef, cwd, run.skipped);
  const extensions: Record<string, RegistryExtensionEntry> = { ...index.extensions };
  const publishedAt = git.commitTime(mainRef, { cwd });
  for await (const o of validateUnsigned({
    git,
    validate: deps.validate,
    ref: mainRef,
    cwd,
    dirs,
    signedDirs,
    config: config.config,
    work,
    bindings: () => ({ ...admission.index, extensions }),
  })) {
    if (o.kind === "skipped") {
      run.skipped.push({ dir: o.dir, reason: o.reason });
      continue;
    }
    const v = o.verdict;
    // sequential by design - one sandboxed role at a time, inside the validation loop
    const entry = await recordVersion(
      run,
      { verdict: v, packageBytes: o.candidate.packageBytes },
      { gateway: opts.gateway, work, deadline },
      deps,
    );
    // `sign` will not sign a version with evals and no score: later candidates must not bind to it.
    if (entry !== undefined && "error" in entry) continue;
    addVersion(extensions, v, publishedAt);
  }
  return run;
}

/** Run the `score` mode: write `opts.out`. Throws (failing the run) on a refusal. */
export async function runScore(opts: ScoreOptions, deps: ScoreDeps = SHARED): Promise<ScoresFile> {
  const deadline = deps.now() + SCORE_RUN_BUDGET_MS;
  assertGateway(opts.gateway);
  const defaultBranch = opts.defaultBranch ?? deps.git.remoteDefaultBranch({ cwd: opts.workspace });
  const work = mkdtempSync(join(deps.tmpdir(), "nimbus-registry-score-"));
  let r: ScoreRun;
  try {
    r = await scoreAll({ ...opts, defaultBranch }, deps, work, deadline);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  writeFileAtomic(opts.out, `${JSON.stringify(r.scores, null, 2)}\n`);
  reportScores(deps.io, r);
  return r.scores;
}
