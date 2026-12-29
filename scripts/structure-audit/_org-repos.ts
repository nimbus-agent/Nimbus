/**
 * Which of the organisation's repositories a weekly audit reads: every active one but those it
 * leaves out by name. Taken from GitHub, because each audit used to keep a list of its own and new
 * repositories were missing from all of them for months.
 */
import { type GhResult, runGh } from "./_gh-audit.ts";

/** The non-empty lines of a `gh --jq` answer. */
export function outputLines(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** Every repository that is not archived, or `null` when GitHub did not answer. */
export function listActiveRepos(run: (args: string[]) => GhResult = runGh): string[] | null {
  const res = run([
    "gh",
    "api",
    "--paginate",
    "orgs/nimbus-agent/repos",
    "--jq",
    ".[] | select(.archived == false) | .name",
  ]);
  return res.ok ? outputLines(res.stdout) : null;
}

const GENERATED = "holds generated package files only, and no pull requests from outside";

/** The repositories without a CLA check, and why. */
export const WITHOUT_CLA_CHECK: Readonly<Record<string, string>> = {
  "homebrew-tap": GENERATED,
  "linux-repo": GENERATED,
  "scoop-bucket": GENERATED,
};

/** The repositories without review settings of their own, and why. */
export const WITHOUT_REVIEW_SETTINGS: Readonly<Record<string, string>> = {
  ...WITHOUT_CLA_CHECK,
  ".github": "shared templates and small actions; no review settings were set up there",
  "nimbus-trust": "publisher keys and signed statements; no review settings were set up there",
};

/**
 * The active repositories without the left-out ones. A left-out name that is no active repository
 * is an error: it was renamed or archived, and the entry would hide the next one of that name.
 */
export function reposToAudit(
  active: readonly string[],
  leftOut: Readonly<Record<string, string>>,
): { repos: string[]; errors: string[] } {
  return {
    repos: active.filter((repo) => !Object.hasOwn(leftOut, repo)),
    errors: Object.keys(leftOut)
      .filter((repo) => !active.includes(repo))
      .map((repo) => `${repo}: left out by name, but there is no active repository of that name`),
  };
}
