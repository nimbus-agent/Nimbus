/** The seams of `nimbus extension publish`, its refusal type and the one way it runs git. */

import type { RunTool } from "../../lib/run-git.ts";

export interface PublishDeps {
  runTool: RunTool;
  /** Where the work dir and a temp clone go. */
  tmpdir: () => string;
  log: (s: string) => void;
  err: (s: string) => void;
  /** The clone URL of `<owner>/<repo>`; tests point it at a local bare repo. */
  repoUrl: (repo: string) => string;
}

/** A refusal or a failed tool, with the exit code it maps to. */
export class PublishError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2 = 2,
  ) {
    super(message);
  }
}

/** Run git in `cwd`; a non-zero exit is a `PublishError` (exit 1) carrying git's own message. */
export async function git(deps: PublishDeps, cwd: string, args: string[]): Promise<string> {
  const r = await deps.runTool("git", args, { cwd });
  if (r.code !== 0) {
    const what = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-c") ?? "";
    throw new PublishError(`git ${what} failed: ${r.stderr.trim()}`, 1);
  }
  return r.stdout;
}
