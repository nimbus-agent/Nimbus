/** A working clone of the registry repository, its origin checked and its branches current. */

import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { rmDirWithRetry } from "../../lib/rm-dir-with-retry.ts";
import type { PublishArgs } from "./args.ts";
import { git, type PublishDeps, PublishError } from "./context.ts";

export const PAGES = "gh-pages";

export interface RemoteState {
  defaultBranch: string;
}

/** The remote's default branch; refuses a remote with no `gh-pages`, since it has no signed index. */
async function readRemote(
  deps: PublishDeps,
  cwd: string,
  remote: string,
  repo: string,
): Promise<RemoteState> {
  const refs = await git(deps, cwd, [
    "ls-remote",
    "--symref",
    remote,
    "HEAD",
    `refs/heads/${PAGES}`,
  ]);
  const lines = refs.split(/\r?\n/);
  if (!lines.some((l) => l.endsWith(`\trefs/heads/${PAGES}`))) {
    throw new PublishError(
      `registry not initialised: ${repo} has no ${PAGES} branch holding a signed index.json`,
    );
  }
  const head = lines.find((l) => l.startsWith("ref: refs/heads/") && l.endsWith("\tHEAD"));
  const defaultBranch = head?.slice("ref: refs/heads/".length, -"\tHEAD".length) ?? "main";
  return { defaultBranch };
}

const GITHUB_REMOTE_RE =
  /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+)\/([^/]+)$/i;

/**
 * A comparable form of a remote URL: `https://github.com/<o>/<r>[.git][/]`,
 * `ssh://git@github.com/<o>/<r>[.git]` and `git@github.com:<o>/<r>[.git]` all become
 * `github.com/<o>/<r>`; anything else (a local path in tests) keeps its own text. Case-insensitive.
 */
/** A loop, not a `/+$` regex, which backtracks quadratically on a long run of slashes. */
function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === "/") end--;
  return s.slice(0, end);
}

export function normaliseRemoteUrl(url: string): string {
  const trimmed = stripTrailingSlashes(url.trim().replaceAll("\\", "/")).replace(/\.git$/i, "");
  const gh = GITHUB_REMOTE_RE.exec(trimmed);
  return (gh === null ? trimmed : `github.com/${gh[1]}/${gh[2]}`).toLowerCase();
}

/** Refuses a `--clone` whose `origin` is not the registry the PR will target. */
async function assertCloneOrigin(deps: PublishDeps, clone: string, repo: string): Promise<void> {
  const origin = (await git(deps, clone, ["remote", "get-url", "origin"])).trim();
  const expected = deps.repoUrl(repo);
  if (normaliseRemoteUrl(origin) !== normaliseRemoteUrl(expected)) {
    throw new PublishError(
      `${clone}'s origin is ${origin}, not ${expected}; use a clone of ${repo} or omit --clone`,
    );
  }
}

/** A working clone with `origin/gh-pages` and `origin/<default>` current, and whether it is ours. */
export async function openClone(
  a: PublishArgs,
  deps: PublishDeps,
  work: string,
): Promise<{ clone: string; temp: boolean; remote: RemoteState }> {
  if (a.clone !== undefined) {
    const clone = a.clone;
    if ((await git(deps, clone, ["status", "--porcelain"])).trim() !== "") {
      throw new PublishError(`${clone} is not clean; commit or discard its changes first`);
    }
    await assertCloneOrigin(deps, clone, a.repo);
    const remote = await readRemote(deps, clone, "origin", a.repo);
    await git(deps, clone, [
      "fetch",
      "origin",
      `+refs/heads/${PAGES}:refs/remotes/origin/${PAGES}`,
      `+refs/heads/${remote.defaultBranch}:refs/remotes/origin/${remote.defaultBranch}`,
    ]);
    return { clone, temp: false, remote };
  }
  const url = deps.repoUrl(a.repo);
  const remote = await readRemote(deps, work, url, a.repo);
  const clone = mkdtempSync(join(deps.tmpdir(), "nimbus-publish-clone-"));
  try {
    await git(deps, work, ["clone", "--depth", "1", "--no-single-branch", "--", url, clone]);
  } catch (e) {
    rmDirWithRetry(clone);
    throw e;
  }
  return { clone, temp: true, remote };
}
