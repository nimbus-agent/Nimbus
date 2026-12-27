import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { RunTool } from "../lib/run-git.ts";

/**
 * `nimbus guard install [--repo <path>]` and `nimbus guard uninstall [--repo <path>]`: the customer-data
 * guard's git pre-commit hook (Phase 12 Wave 5, slice 3). The hook runs `nimbus guard check-staged --commit`,
 * which blocks a commit whose staged added lines hold customer data the guard knows. `--commit` (ruling R14,
 * a deviation from the plan's hook text) is what ends the check and spends an allowance; without it the
 * command is a dry run, so running it by hand never uses up the owner's allowance. An existing `pre-commit` is
 * kept as `pre-commit.nimbus-chained` and run before the check, so what it stages is checked too; `uninstall`
 * puts it back.
 *
 * Local only: neither command talks to the gateway.
 */

/** The line that marks a `pre-commit` as ours: install is a no-op over it, uninstall removes only it. */
export const GUARD_HOOK_MARKER =
  "# nimbus-guard pre-commit hook (nimbus guard uninstall removes it)";

/** The name an existing hook is kept under while ours is installed. */
export const CHAINED_HOOK = "pre-commit.nimbus-chained";

/** The line a hand-managed hook (husky, a shared hooks dir) ends with to run the check. */
export const GUARD_HOOK_LINE = "nimbus guard check-staged --commit || exit 1";

/**
 * The hook, POSIX `sh` with LF line endings. With no `nimbus` on PATH it blocks the commit and says how to
 * skip the check (ruling Q9(a)); it never touches `GIT_INDEX_FILE`, so `git commit -a` is checked too.
 */
export const GUARD_HOOK_SCRIPT = [
  "#!/bin/sh",
  GUARD_HOOK_MARKER,
  "if ! command -v nimbus >/dev/null 2>&1; then",
  '  echo "nimbus is not on PATH; install Nimbus or add it to PATH, or skip this check with git commit --no-verify" >&2',
  "  exit 1",
  "fi",
  `if [ -x "$(dirname "$0")/${CHAINED_HOOK}" ]; then`,
  `  "$(dirname "$0")/${CHAINED_HOOK}" "$@" || exit $?`,
  "fi",
  GUARD_HOOK_LINE,
  "",
].join("\n");

export interface GuardHookIo {
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
}

export interface GuardHookDeps {
  readonly run: RunTool;
  readonly io: GuardHookIo;
  /** Test seam: how the hook file is created. */
  readonly createHook?: (path: string) => boolean;
}

/** One git command's trimmed stdout, or `undefined` (with its stderr printed) when it failed. */
async function gitOut(
  deps: GuardHookDeps,
  repo: string,
  args: string[],
): Promise<string | undefined> {
  const r = await deps.run("git", ["-C", repo, ...args], { cwd: repo });
  if (r.code !== 0) {
    deps.io.err(`nimbus guard: git ${args.join(" ")} failed: ${r.stderr.trim()}\n`);
    return undefined;
  }
  return r.stdout.trim();
}

/** True when `child` is `parent` or lies inside it (case-insensitive on Windows, via `path.relative`). */
function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * The repository's hooks dir, or `undefined` after printing why not. A `core.hooksPath` that resolves
 * outside the git dir (husky, `.githooks`, a shared dir) is someone else's to manage, so install refuses and
 * prints the one line to add to that dir's `pre-commit` (ruling Q9(f)).
 */
async function hooksDirOf(deps: GuardHookDeps, repo: string): Promise<string | undefined> {
  const hooks = await gitOut(deps, repo, ["rev-parse", "--git-path", "hooks"]);
  const common = await gitOut(deps, repo, ["rev-parse", "--git-common-dir"]);
  if (hooks === undefined || common === undefined) return undefined;
  const dir = resolve(repo, hooks);
  const configured = await deps.run("git", ["-C", repo, "config", "core.hooksPath"], {
    cwd: repo,
  });
  if (
    configured.code === 0 &&
    configured.stdout.trim() !== "" &&
    !isInside(resolve(repo, common), dir)
  ) {
    deps.io.err(
      `nimbus guard: core.hooksPath points outside the repository's git dir, so the hook is yours to manage there.\nadd this as the last line of ${join(dir, "pre-commit")}: ${GUARD_HOOK_LINE}\n`,
    );
    return undefined;
  }
  return dir;
}

const errorCode = (err: unknown): unknown =>
  err instanceof Error && "code" in err ? err.code : undefined;

/** The hook file's text, or `undefined` when there is none. */
function readHook(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") return undefined;
    throw err;
  }
}

const isOurs = (path: string): boolean => readHook(path)?.includes(GUARD_HOOK_MARKER) === true;

/** True for a link whose target is gone: `readHook` finds no file there, but the name is taken. */
const isBrokenLink = (path: string): boolean =>
  !existsSync(path) && lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * Creates the hook file; `false` when something is already there, which is never overwritten. A file that could
 * not be finished is removed again.
 */
export function createHookFile(
  path: string,
  // The umask may have narrowed the mode the file is created with.
  makeExecutable: (path: string) => void = (p) => chmodSync(p, 0o755),
): boolean {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o755);
  } catch (err) {
    if (errorCode(err) === "EEXIST") return false;
    throw err;
  }
  try {
    try {
      writeFileSync(fd, GUARD_HOOK_SCRIPT, "utf8");
    } finally {
      closeSync(fd);
    }
    makeExecutable(path);
  } catch (err) {
    rmSync(path, { force: true });
    throw err;
  }
  return true;
}

/** Installs the hook; returns the exit code. Over our own hook it changes nothing. */
export async function installGuardHook(repo: string, deps: GuardHookDeps): Promise<number> {
  const dir = await hooksDirOf(deps, repo);
  if (dir === undefined) return 1;
  const hook = join(dir, "pre-commit");
  const chained = join(dir, CHAINED_HOOK);
  const current = readHook(hook);
  if (current?.includes(GUARD_HOOK_MARKER) === true) {
    deps.io.out(`The customer-data guard's pre-commit hook is already installed in ${dir}.\n`);
    return 0;
  }
  // Creating the hook would not refuse it everywhere: on Windows `wx` creates the link's target.
  if (isBrokenLink(hook)) {
    deps.io.err(
      `nimbus guard: ${hook} is a broken link; it was left as it is. Repair or remove it and run install again\n`,
    );
    return 1;
  }
  if (current !== undefined) {
    if (existsSync(chained)) {
      deps.io.err(
        `nimbus guard: ${chained} already exists, so the current pre-commit hook cannot be kept under that name; move one of them and run install again\n`,
      );
      return 1;
    }
    renameSync(hook, chained);
  }
  mkdirSync(dir, { recursive: true });
  let created: boolean;
  try {
    created = (deps.createHook ?? createHookFile)(hook);
  } catch (err) {
    if (current !== undefined && !existsSync(hook)) renameSync(chained, hook);
    throw err;
  }
  if (!created) {
    const kept = current === undefined ? "" : ` Your earlier hook is now ${chained}.`;
    deps.io.err(
      `nimbus guard: ${hook} appeared while installing; it was left as it is.${kept} Check it and run install again\n`,
    );
    return 1;
  }
  if (current !== undefined) {
    deps.io.out(`Kept your pre-commit hook as ${chained}; it runs before the check.\n`);
  }
  deps.io.out(
    `Installed the customer-data guard's pre-commit hook in ${dir}. A commit whose staged additions hold customer data is blocked; \`nimbus guard uninstall\` removes the hook.\n`,
  );
  return 0;
}

/** Removes our hook and restores the chained one; refuses to remove a `pre-commit` that is not ours. */
export async function uninstallGuardHook(repo: string, deps: GuardHookDeps): Promise<number> {
  const hooks = await gitOut(deps, repo, ["rev-parse", "--git-path", "hooks"]);
  if (hooks === undefined) return 1;
  const dir = resolve(repo, hooks);
  const hook = join(dir, "pre-commit");
  const chained = join(dir, CHAINED_HOOK);
  if (existsSync(hook) && !isOurs(hook)) {
    deps.io.err(
      `nimbus guard: ${hook} was not installed by nimbus guard install; it was left as it is\n`,
    );
    return 1;
  }
  if (existsSync(hook)) rmSync(hook);
  else if (!existsSync(chained)) {
    deps.io.out(`The customer-data guard's pre-commit hook is not installed in ${dir}.\n`);
    return 0;
  }
  if (existsSync(chained)) {
    renameSync(chained, hook);
    deps.io.out(`Removed the customer-data guard's hook and restored your pre-commit hook.\n`);
  } else {
    deps.io.out(`Removed the customer-data guard's pre-commit hook from ${dir}.\n`);
  }
  return 0;
}
