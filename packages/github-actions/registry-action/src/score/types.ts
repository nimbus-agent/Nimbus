/** What a score run is given and what it produces. */

import type {
  EvalBaseline,
  EvalQuality,
  PublishVerdict,
  validatePublish,
} from "../../../../registry-format/src/index.ts";
import type { Skipped } from "../candidates.ts";
import type * as gitTree from "../git-tree.ts";
import type { ActionIo } from "../report.ts";
import type { RunRole, ScoreError } from "../score-role.ts";

export interface ScoreDeps {
  validate: typeof validatePublish;
  git: typeof gitTree;
  io: ActionIo;
  /** Where the score mode's own work directory goes. */
  tmpdir: () => string;
  runRole: RunRole;
  /** Runs the gateway's `__nimbus-eval --baseline` role. */
  runBaseline: RunRole;
  /** The clock the run budget is measured with, in milliseconds. */
  now: () => number;
}

/** One eval-suite result: a quality, or why there is none. */
export type SuiteEntry =
  | { packageSha256: string; quality: EvalQuality }
  | { packageSha256: string; error: ScoreError };

/**
 * One `scores.json` entry: a quality, or why there is none, and/or the baseline check. A version
 * with no eval suite has the baseline alone. The baseline is never inside `quality`.
 */
export type ScoreEntry =
  | { packageSha256: string; quality: EvalQuality; baseline?: EvalBaseline }
  | { packageSha256: string; error: ScoreError; baseline?: EvalBaseline }
  | { packageSha256: string; baseline: EvalBaseline };

/** `scores.json`: entries keyed `<id>@<version>`. */
export type ScoresFile = Record<string, ScoreEntry>;

export interface ScoreOptions {
  /** The registry repository's checkout. */
  workspace: string;
  /** The `nimbus-gateway` input: an absolute path to a gateway executable. */
  gateway: string;
  /** Where `scores.json` is written. */
  out: string;
  /** The default branch; asked of `origin` when absent. */
  defaultBranch?: string;
}

/** Which mode is scoring: what a message may say about signing depends on it. */
export type ScoreMode = "score" | "check" | "score-package";

export interface ScoreRun {
  scores: ScoresFile;
  skipped: Skipped[];
  /** Versions with no baseline, by `<id>@<version>`: the code that says why. */
  noBaseline: Map<string, string>;
  /** Versions that are starter packs: they never run, so nothing is recorded. */
  starterPacks: string[];
}

/** What `scoreVersion` needs of the candidate: the verdict's facts and the package bytes. */
export type VersionCandidate = {
  verdict: Pick<PublishVerdict, "id" | "version" | "packageSha256" | "hasEvals" | "starterPack">;
  packageBytes: Uint8Array;
};

/**
 * Where and until when a version is scored; no `deadline` means no run budget (`check`). `mode` sets
 * what the warnings say about signing, and is `score` when absent.
 */
export type VersionAt = { gateway: string; work: string; deadline?: number; mode?: ScoreMode };

/** What `scoreVersion` runs with. `noBaseline` hears the code when a version gets no baseline. */
export type VersionDeps = Pick<ScoreDeps, "runRole" | "runBaseline" | "now" | "io"> & {
  noBaseline?: (code: string) => void;
};
