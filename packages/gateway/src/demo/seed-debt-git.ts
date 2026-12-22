import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { dirname, join } from "node:path";

import { extensionProcessEnv } from "../extensions/spawn-env.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";

/**
 * Makes the demo workspace a real git repository whose history matches the corpus, so `incident.debt` — which
 * reads when each file was last committed in the owner's checkout — has dates to read. A demo Gateway never syncs,
 * so nothing re-reads this repository into the index: the seeded blame and graph stay as written.
 *
 * Git runs cut off from the owner's setup: no system or global config (`GIT_CONFIG_NOSYSTEM`,
 * `GIT_CONFIG_GLOBAL` = the null device), no template, no hooks, no signing, no fsmonitor, no prompt, no window.
 * The remote it adds is never fetched. Everything it writes is inside the demo workspace.
 */

export type ReplayCommit = {
  readonly id: string;
  readonly subject: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly timeMs: number;
};

export type ReplayFile = {
  /** POSIX, relative to the root. */
  readonly path: string;
  readonly lines: readonly string[];
  /** For each line, the id of the commit that wrote it. */
  readonly blame: readonly string[];
};

export type SpawnFn = typeof Bun.spawn;

const GIT_TIMEOUT_MS = 15_000;
/** Git for Windows cannot open `\\.\nul` (`os.devNull` there) as a config file; it reads `NUL` as empty. */
export function noConfigFile(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "NUL" : devNull;
}

async function git(
  root: string,
  args: readonly string[],
  extraEnv: Record<string, string>,
  spawn: SpawnFn,
): Promise<void> {
  const proc = spawn(
    [
      "git",
      "-C",
      root,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.autocrlf=false",
      "-c",
      "commit.gpgsign=false",
      "-c",
      `core.hooksPath=${join(root, ".git", "no-hooks")}`,
      ...args,
    ],
    {
      env: extensionProcessEnv({
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: noConfigFile(),
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C",
        ...extraEnv,
      }),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
      signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
    },
  );
  const code = await proc.exited;
  if (code !== 0) throw new Error(`git ${args[0] ?? ""} exited ${String(code)}`);
}

/** The text of `file` as of commit `upTo` (an index into the time order): the lines written at or before it. */
export function fileAsOf(
  file: ReplayFile,
  order: ReadonlyMap<string, number>,
  upTo: number,
): string {
  const kept = file.lines.filter((_, i) => (order.get(file.blame[i] ?? "") ?? Infinity) <= upTo);
  return kept.length === 0 ? "" : `${kept.join("\n")}\n`;
}

/** Commits in time order, ties by id, so the replay is the same on every run. */
export function replayOrder(commits: readonly ReplayCommit[]): ReplayCommit[] {
  return [...commits].sort((a, b) => a.timeMs - b.timeMs || codeUnitCompare(a.id, b.id));
}

/**
 * One commit per corpus commit, oldest first; each writes, for every file it blames, the lines written at or
 * before it and stages only those files, so every commit carries a real diff and the last leaves the files as
 * the corpus has them. Returns false, with any partial `.git` removed, when git is missing or fails.
 */
export async function writeGitHistory(
  root: string,
  commits: readonly ReplayCommit[],
  files: readonly ReplayFile[],
  remoteUrl: string,
  spawn: SpawnFn = Bun.spawn,
): Promise<boolean> {
  const sorted = replayOrder(commits);
  const order = new Map(sorted.map((c, i) => [c.id, i]));
  for (const f of files) {
    for (const id of f.blame) {
      if (!order.has(id)) throw new Error(`demo seed: ${f.path} blames unknown commit ${id}`);
    }
  }
  try {
    await git(root, ["init", "-q", "--template=", "--initial-branch=main"], {}, spawn);
    for (const [i, c] of sorted.entries()) {
      const touched = files.filter((f) => f.blame.includes(c.id));
      if (touched.length === 0) continue;
      for (const f of touched) {
        const abs = join(root, ...f.path.split("/"));
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, fileAsOf(f, order, i));
      }
      await git(root, ["add", "--", ...touched.map((f) => f.path)], {}, spawn);
      const date = new Date(c.timeMs).toISOString();
      await git(
        root,
        ["commit", "-q", "--no-verify", "-m", c.subject],
        {
          GIT_AUTHOR_NAME: c.authorName,
          GIT_AUTHOR_EMAIL: c.authorEmail,
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_NAME: c.authorName,
          GIT_COMMITTER_EMAIL: c.authorEmail,
          GIT_COMMITTER_DATE: date,
        },
        spawn,
      );
    }
    await git(root, ["remote", "add", "origin", remoteUrl], {}, spawn);
    return true;
  } catch {
    rmSync(join(root, ".git"), { recursive: true, force: true });
    // Leave the files as the corpus has them, whatever commit the replay stopped at.
    for (const f of files) {
      const abs = join(root, ...f.path.split("/"));
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, `${f.lines.join("\n")}\n`);
    }
    return false;
  }
}
