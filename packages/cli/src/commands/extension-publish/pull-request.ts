/** Opens the pull request through `gh`, or prints the commands that would. */

import {
  type PublishVerdict,
  publisherKeyFingerprint,
  type TrustStatement,
  trustStatementId,
} from "@nimbus-dev/registry-format";
import { quoteForPrintedCommand } from "../../lib/shell-quote.ts";
import type { PublishArgs } from "./args.ts";
import { git, type PublishDeps, PublishError } from "./context.ts";

const FORK_REMOTE = "fork";

function prBody(v: PublishVerdict, statements: readonly TrustStatement[]): string {
  const ids = statements.map((s) => `${s.kind} ${trustStatementId(s).slice(0, 12)}`).join(", ");
  const carried = statements.length === 0 ? "" : ` Carries ${ids}.`;
  return (
    `Publishes ${v.id}@${v.version} (${v.channel}) from publisher ${v.publisher.id}, ` +
    `key fingerprint ${publisherKeyFingerprint(v.publisher.key)}.${carried} Opened by nimbus extension publish.`
  );
}

/** Quote an argument for a printed command line; plain tokens stay bare, nothing else expands. */
const q = (arg: string): string => quoteForPrintedCommand(arg);

export function printManualSteps(
  deps: PublishDeps,
  a: PublishArgs,
  clone: string,
  defaultBranch: string,
  branch: string,
  v: PublishVerdict,
  statements: readonly TrustStatement[],
): void {
  const pr = [
    "gh pr create --repo",
    a.repo,
    "--base",
    defaultBranch,
    "--head",
    `<your-github-user>:${branch}`,
    "--title",
    `"Publish ${v.id}@${v.version}"`,
    "--body",
    q(prBody(v, statements)),
  ].join(" ");
  deps.log(
    `Committed ${v.id}@${v.version} on branch ${branch} in ${clone}.\n` +
      "To open the pull request, run:\n" +
      `  cd ${q(clone)}\n` +
      `  gh repo fork --remote --remote-name ${FORK_REMOTE}\n` +
      `  git push ${FORK_REMOTE} ${branch}\n` +
      `  ${pr}\n` +
      `(Without gh: fork ${a.repo} on github.com, then \`git remote add ${FORK_REMOTE} ` +
      `https://github.com/<your-github-user>/${a.repo.split("/")[1] ?? ""}.git\`, push, and open ` +
      "the pull request in the browser.)\n",
  );
}

/** `<owner>` of a fork remote URL: `https://github.com/<owner>/<repo>`, `git@github.com:<owner>/<repo>`. */
function forkOwner(url: string): string {
  const parts = url
    .trim()
    .split(/[/:\\]/)
    .filter((p) => p !== "");
  const owner = parts.at(-2);
  if (owner === undefined) throw new PublishError(`cannot tell the fork's owner from ${url}`, 1);
  return owner;
}

/** Fork, push and open the PR through `gh`. Returns the PR URL gh printed. */
export async function openPullRequest(
  deps: PublishDeps,
  a: PublishArgs,
  clone: string,
  defaultBranch: string,
  branch: string,
  v: PublishVerdict,
  statements: readonly TrustStatement[],
): Promise<string> {
  const gh = async (args: string[]): Promise<string> => {
    const r = await deps.runTool("gh", args, { cwd: clone });
    if (r.code !== 0) throw new PublishError(`gh ${args[0]} failed: ${r.stderr.trim()}`, 1);
    return r.stdout;
  };
  const forkUrl = async (): Promise<string | undefined> => {
    const r = await deps.runTool("git", ["remote", "get-url", FORK_REMOTE], { cwd: clone });
    return r.code === 0 ? r.stdout.trim() : undefined;
  };
  // An existing `fork` remote (a re-run, or the author's own) is reused, never re-forked.
  let url = await forkUrl();
  if (url === undefined) {
    // No repository argument: gh forks the clone's own `origin`, already verified to be `a.repo`,
    // and only then adds the `fork` remote to this clone.
    await gh(["repo", "fork", "--remote", "--remote-name", FORK_REMOTE]);
    url = await forkUrl();
  }
  if (url === undefined) {
    // gh forked but added no remote: point one at the signed-in user's fork.
    const login = (await gh(["api", "user", "--jq", ".login"])).trim();
    url = `https://github.com/${login}/${a.repo.split("/")[1] ?? ""}.git`;
    await git(deps, clone, ["remote", "add", FORK_REMOTE, url]);
  }
  const owner = forkOwner(url);
  await git(deps, clone, ["push", FORK_REMOTE, branch]);
  const prUrl = await gh([
    "pr",
    "create",
    "--repo",
    a.repo,
    "--base",
    defaultBranch,
    "--head",
    `${owner}:${branch}`,
    "--title",
    `Publish ${v.id}@${v.version}`,
    "--body",
    prBody(v, statements),
  ]);
  return prUrl.trim();
}
