/**
 * `mode: sign` — the content boundary, run behind the `registry-signing` environment's required
 * approval (design § 7.4, § 11.6–11.8). Every attempt starts from a fresh fetch of the default
 * branch and `gh-pages`, and refuses — failing the run with nothing signed or pushed — when:
 *
 * - the signed `gh-pages` index does not verify against its own root key;
 * - the `root-key` input's public half is not that index's `rootKey`;
 * - the default branch's `nimbus-registry.json` is missing or loosens `gh-pages`'s copy (§ 11.6);
 * - an already-signed version's `manifest.json` or `package.tgz` changed or was deleted (§ 11.7).
 *
 * Only then is every unsigned `extensions/<id>/<version>/` validated with `validatePublish` against
 * the signed bindings (plus the ones this run adds before it). A dir that fails is SKIPPED with a
 * `::warning::` and a summary line and the run still succeeds (§ 11.8). Passing dirs become entries,
 * the index is re-signed at `sequence + 1`, and the site is committed to `gh-pages` and pushed; a
 * push that loses a race starts over from the top, at most `MAX_ATTEMPTS` times. Nothing new means
 * no new signature and no commit.
 *
 * With the `scores` input (eval spec § 4.6, ruling R8), `scores.json` from the secret-free score job
 * is read ONCE per run, as untrusted input: a version whose package holds eval suites is signed
 * only with a valid score bound to its own `<id>@<version>` and `packageSha256`, and that score
 * becomes its `quality`; without one it is skipped (and binds nothing for later candidates). A
 * version without eval suites is signed with no `quality`. Without the input, nothing changes.
 *
 * The root key is a secret. It is parsed in memory only, never written to disk, and never named in
 * a message: refusals name fingerprints of PUBLIC keys. `main.ts` masks the input before this runs.
 */

import { tmpdir as osTmpdir } from "node:os";
import {
  publicKeyFromSeed,
  readScores,
  type Scores,
  signIndex,
  validatePublish,
} from "../../../registry-format/src/index.ts";
import * as gitTree from "./git-tree.ts";
import { PAGES_BRANCH } from "./registry-state.ts";
import { GHA_IO } from "./report.ts";
import { parseSeedInput } from "./seed-input.ts";
import { attemptSign } from "./sign/attempt.ts";
import { report, warnSkipped } from "./sign/report.ts";
import type { Attempt, SignDeps, SignOptions, SignRun } from "./sign/types.ts";
import { pushCommit } from "./site-commit.ts";

export type { SignDeps, SignOptions } from "./sign/types.ts";

const ROOT_KEY_REFUSAL =
  'input "root-key" is not a registry root key: expected the base64 of a 32-byte Ed25519 seed, as `nimbus registry maintain init` writes it';

const SHARED: SignDeps = {
  validate: validatePublish,
  sign: signIndex,
  git: gitTree,
  io: GHA_IO,
  tmpdir: osTmpdir,
};

/** Fetch-validate-sign-push attempts before a push that keeps losing the race fails the run. */
const MAX_ATTEMPTS = 3;

async function signLoop(
  opts: SignOptions,
  seed: Uint8Array,
  scores: Scores | undefined,
  deps: SignDeps,
): Promise<void> {
  const rootKey = Buffer.from(publicKeyFromSeed(seed)).toString("base64");
  const defaultBranch = opts.defaultBranch ?? deps.git.remoteDefaultBranch({ cwd: opts.workspace });
  let last: Attempt | undefined;
  const run: SignRun = { seed, rootKey, memo: new Map(), scores };
  try {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      last = await attemptSign({ ...opts, defaultBranch }, run, deps);
      if (last.commit === undefined) {
        report(deps.io, last, false);
        return;
      }
      await deps.beforePush?.(attempt);
      if (pushCommit(last.commit, PAGES_BRANCH, opts.workspace) === "pushed") {
        report(deps.io, last, true);
        return;
      }
      deps.io.log(`${PAGES_BRANCH} moved during attempt ${String(attempt)}; starting over`);
    }
  } catch (e) {
    // A dir this run skipped is still worth naming when the run itself then fails.
    if (last !== undefined) warnSkipped(deps.io, last);
    throw e;
  }
  warnSkipped(deps.io, last as Attempt);
  throw new Error(
    `refusing to continue: the push to ${PAGES_BRANCH} lost to a concurrent update ${String(MAX_ATTEMPTS)} times`,
  );
}

/** Run the `sign` mode. Throws (failing the run, nothing pushed) on any refusal. */
export async function runSign(opts: SignOptions, deps: SignDeps = SHARED): Promise<void> {
  const seed = parseSeedInput(opts.rootKey, ROOT_KEY_REFUSAL);
  try {
    // Read once, before anything is fetched: every attempt of this run signs the same scores.
    const scores = opts.scores === undefined ? undefined : readScores(opts.scores);
    await signLoop(opts, seed, scores, deps);
  } finally {
    seed.fill(0);
  }
}
