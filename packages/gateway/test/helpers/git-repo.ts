import { noConfigFile } from "../../src/demo/seed-debt-git.ts";
import { extensionProcessEnv } from "../../src/extensions/spawn-env.ts";

/**
 * Git repositories for tests. Git runs cut off from the computer's own setup: no system or user config, and no `GIT_*`
 * variable of a hook that started the tests. So a developer's commit signing, hooks or templates never reach a test.
 */

export type GitAuthor = { readonly name: string; readonly email: string };

export type GitRunOptions = {
  /** The author and commit date. */
  readonly date?: string;
  readonly stdin?: string;
};

/** Runs git in `dir` and returns what it printed, trimmed; throws with git's own words when it fails. */
export function git(dir: string, ...args: string[]): string {
  return gitWith(dir, {}, ...args);
}

/** {@link git} with a fixed date or an input. */
export function gitWith(dir: string, opts: GitRunOptions, ...args: string[]): string {
  const { date, stdin } = opts;
  const run = Bun.spawnSync(["git", "-C", dir, ...args], {
    env: extensionProcessEnv({
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: noConfigFile(),
      GIT_TERMINAL_PROMPT: "0",
      ...(date === undefined ? {} : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
    }),
    windowsHide: true,
    ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin, "utf8") }),
  });
  if (run.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} exited ${String(run.exitCode)}: ${run.stderr.toString()}`,
    );
  }
  return run.stdout.toString().trim();
}

/** Makes `dir` an empty repository on branch `main` whose commits are by `author`. */
export function initGitRepo(
  dir: string,
  author: GitAuthor = { name: "Test", email: "test@example.com" },
): void {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", author.name);
  git(dir, "config", "user.email", author.email);
}

/** Commits everything in `dir`. */
export function commitAll(dir: string, message: string, opts: GitRunOptions = {}): void {
  git(dir, "add", "-A");
  gitWith(dir, opts, "commit", "-q", "-m", message);
}
