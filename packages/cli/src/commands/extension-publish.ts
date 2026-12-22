/**
 * `nimbus extension publish <dir> --registry-repo <owner/repo> [--clone <path>] [--channel
 * stable|beta] [--statement <file>]... [--no-pr]` (design § 7.2, § 11.9): opens a pull request that
 * adds `extensions/<id>/<version>/{manifest.json,package.tgz,publish-request.json}` to a
 * git-repository registry, plus `statements/<id>.json` for each publisher-signed trust statement
 * given (`nimbus extension key rotate|revoke`), so a rotation and the first version signed by the
 * new key land in one pull request. No gateway, no Vault, no token: `gh` owns GitHub auth and
 * Nimbus never reads it.
 *
 * Everything that can refuse runs before the first git WRITE: the package is packed and validated
 * by the same `validatePublish` the registry's own check runs, against the signed `index.json` on
 * `gh-pages` — verified against its own root key first (the validator trusts its index) — with the
 * given statements admitted by the same `admitPublisherStatements` the registry's sign job runs.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir as osTmpdir } from "node:os";
import { join } from "node:path";
import {
  packExtensionDir,
  publisherKeyFingerprint,
  RegistryError,
  validatePublish,
} from "@nimbus-dev/registry-format";
import { buildPublishCandidate } from "../lib/publish-candidate.ts";
import { rmDirWithRetry } from "../lib/rm-dir-with-retry.ts";
import { runTool } from "../lib/run-git.ts";
import { type PublishArgs, parsePublishArgs, USAGE } from "./extension-publish/args.ts";
import { commitBranch } from "./extension-publish/branch-commit.ts";
import { type PublishDeps, PublishError } from "./extension-publish/context.ts";
import { openPullRequest, printManualSteps } from "./extension-publish/pull-request.ts";
import { openClone, type RemoteState } from "./extension-publish/registry-clone.ts";
import {
  admitStatements,
  readConfig,
  readSignedIndex,
  siblingsOnOtherKeys,
  statementArgs,
} from "./extension-publish/registry-read.ts";

export type { PublishDeps } from "./extension-publish/context.ts";
export { normaliseRemoteUrl } from "./extension-publish/registry-clone.ts";

const DEFAULT_DEPS: PublishDeps = {
  runTool,
  tmpdir: osTmpdir,
  log: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  repoUrl: (repo) => `https://github.com/${repo}.git`,
};

async function publish(a: PublishArgs, deps: PublishDeps): Promise<number> {
  const work = mkdtempSync(join(deps.tmpdir(), "nimbus-publish-"));
  let clone: { clone: string; temp: boolean; remote: RemoteState } | undefined;
  let keepClone = false;
  try {
    const statementValues = statementArgs(a.statements);
    const tgz = join(work, "package.tgz");
    await packExtensionDir(a.dir, tgz);
    const candidate = await buildPublishCandidate(tgz, work, a.channel);

    clone = await openClone(a, deps, work);
    const { defaultBranch } = clone.remote;
    const index = await readSignedIndex(deps, clone.clone, a.repo);
    const config = await readConfig(deps, clone.clone, defaultBranch);
    // Exactly what the sign job will do: admit the statements, then validate against the result.
    const admission = admitStatements(index, statementValues);
    const statements = admission.admitted;
    const v = await validatePublish(candidate, admission.index, config, work);

    const branch = `publish/${v.id}/${v.version}`;
    await commitBranch(
      deps,
      clone.clone,
      defaultBranch,
      branch,
      v,
      {
        manifest: candidate.manifestBytes,
        package: candidate.packageBytes,
        request: candidate.publishRequestBytes,
      },
      statements,
    );
    const siblings = siblingsOnOtherKeys(index, v);
    if (siblings.length > 0) {
      deps.log(
        `Publisher ${v.publisher.id}'s ${siblings.join(", ")} still bound to an earlier key: ` +
          `republish each under key ${publisherKeyFingerprint(v.publisher.key)} so users who trust ` +
          "only the new key can install them without a key conflict.\n",
      );
    }

    const ghReady =
      !a.noPr && (await deps.runTool("gh", ["auth", "status"], { cwd: clone.clone })).code === 0;
    if (!ghReady) {
      keepClone = true;
      if (!a.noPr) deps.log("gh is not installed or not signed in; not opening the PR.\n");
      printManualSteps(deps, a, clone.clone, defaultBranch, branch, v, statements);
      return 0;
    }
    try {
      const url = await openPullRequest(deps, a, clone.clone, defaultBranch, branch, v, statements);
      deps.log(`Opened ${url}\n`);
      return 0;
    } catch (e) {
      keepClone = true;
      printManualSteps(deps, a, clone.clone, defaultBranch, branch, v, statements);
      throw e;
    }
  } finally {
    rmDirWithRetry(work);
    if (clone?.temp === true && !keepClone) rmDirWithRetry(clone.clone);
  }
}

/** Exit 0 on success; 2 for a usage error or a refusal (`CODE: detail`); 1 for a failed tool or anything unexpected. */
export async function runExtensionPublish(
  args: string[],
  deps: PublishDeps = DEFAULT_DEPS,
): Promise<number> {
  let parsed: PublishArgs;
  try {
    parsed = parsePublishArgs(args);
  } catch (e) {
    deps.err(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  try {
    return await publish(parsed, deps);
  } catch (e) {
    if (e instanceof RegistryError) {
      deps.err(`${e.message}\n`);
      return 2;
    }
    if (e instanceof PublishError) {
      deps.err(`${e.message}\n`);
      return e.exitCode;
    }
    deps.err(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
