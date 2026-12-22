/** What a signing run is given, and what one attempt produces. */

import type {
  EvalBaseline,
  EvalQuality,
  RegistryExtensionEntry,
  Scores,
  signIndex,
  validatePublish,
} from "../../../../registry-format/src/index.ts";
import type { Skipped } from "../candidates.ts";
import type * as gitTree from "../git-tree.ts";
import type { ProvenanceResult, VerifyPackage } from "../provenance.ts";
import type { ActionIo } from "../report.ts";
import type { SiteFile } from "../site-commit.ts";

/** Inputs `sign` needs. */
export interface SignOptions {
  /** The registry repository's checkout. */
  workspace: string;
  /** The `root-key` input: base64 of the 32-byte Ed25519 seed `registry maintain init` writes. */
  rootKey: string;
  /** The default branch; asked of `origin` when absent. */
  defaultBranch?: string;
  /** `<owner>/<repo>` (`GITHUB_REPOSITORY`): sets the index's report URL when it has none. */
  repository?: string;
  /** The `github-token` input: what `gh attestation verify` fetches attestations with. */
  githubToken?: string;
  /** The `scores` input: the path of the score job's `scores.json`; absent means no `quality`. */
  scores?: string;
}

/** What `sign` reads, judges, signs and reports with; injectable for tests. */
export interface SignDeps {
  validate: typeof validatePublish;
  sign: typeof signIndex;
  git: typeof gitTree;
  io: ActionIo;
  /** Where the validator's scratch directory goes. */
  tmpdir: () => string;
  /** Called between building the commit and pushing it; tests race a concurrent push here. */
  beforePush?: (attempt: number) => void | Promise<void>;
  /**
   * Verifies a package's build provenance (`gh attestation verify`); the default runs `gh` with the
   * `github-token` input. Never throws: a failure is a reason.
   */
  provenance?: VerifyPackage;
}

export interface Added {
  id: string;
  version: string;
  channel: string;
  quality?: EvalQuality;
  baseline?: EvalBaseline;
}

export interface Attempt {
  /** The commit to push, or `undefined` when `gh-pages` already holds this site. */
  commit: string | undefined;
  added: Added[];
  /** Ids of the publisher statements this run admitted into the index. */
  statements: string[];
  skipped: Skipped[];
  sequence: number;
}

/** Provenance results by package digest: a push-race retry never asks `gh` twice. */
export type ProvenanceMemo = Map<string, ProvenanceResult>;

/** What every attempt of one run shares. */
export interface SignRun {
  seed: Uint8Array;
  /** The root key's public half, base64. */
  rootKey: string;
  memo: ProvenanceMemo;
  /** The `scores` input, read once for the run; `undefined` without the input. */
  scores: Scores | undefined;
}

/** What one attempt accumulates while it takes candidates. */
export interface Batch {
  extensions: Record<string, RegistryExtensionEntry>;
  files: SiteFile[];
  added: Added[];
  skipped: Skipped[];
  publishedAt: string;
  work: string;
}
