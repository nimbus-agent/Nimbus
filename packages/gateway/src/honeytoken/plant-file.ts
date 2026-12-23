import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  type Stats,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { extensionProcessEnv } from "../extensions/spawn-env.ts";
import { ownerOnlyFiles } from "../platform/owner-only-file.ts";
import type { DecoyValue } from "./decoy.ts";

/**
 * The file a decoy is planted in (Phase 12 Wave 4). It must be one git will not commit: the decoy would reach the
 * remote and set off secret scanners. It is read and written byte for byte (`latin1`), whatever its encoding, and a
 * symlink is refused.
 */

/** A refusal whose message is safe to show: it names a path, never a content. */
export class HoneytokenFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HoneytokenFileError";
  }
}

const MAX_FILE_BYTES = 1024 * 1024;
const GIT_TIMEOUT_MS = 10_000;

/** Exit code of `git` in `dir`; -1 when it could not run. */
export type GitExitCode = (dir: string, args: readonly string[]) => Promise<number>;

export const runGitExitCode: GitExitCode = async (dir, args) => {
  try {
    // A repository's own config may name a file monitor to run; this check must run nothing of the repository's.
    const proc = Bun.spawn(["git", "-c", "core.fsmonitor=false", "-C", dir, ...args], {
      env: extensionProcessEnv({}),
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
      signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
    });
    return await proc.exited;
  } catch {
    return -1;
  }
};

function insideRepository(dir: string): boolean {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return true;
    if (dirname(at) === at) return false;
  }
}

function statOf(path: string): Stats | undefined {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st === undefined) return undefined;
  if (!st.isFile()) throw new HoneytokenFileError(`${path} is a link or not a regular file`);
  if (st.size > MAX_FILE_BYTES) throw new HoneytokenFileError(`${path} is larger than 1 MB`);
  return st;
}

/** The path the decoy goes to, its folder resolved. Throws when it may not be planted there. */
export async function resolvePlantFile(
  file: string,
  git: GitExitCode = runGitExitCode,
): Promise<string> {
  if (!isAbsolute(file)) throw new HoneytokenFileError("the file must be an absolute path");
  let dir: string;
  try {
    dir = realpathSync(dirname(file));
  } catch {
    throw new HoneytokenFileError(`the folder ${dirname(file)} does not exist`);
  }
  const path = join(dir, basename(file));
  statOf(path);
  // `check-ignore` answers 0 only for an ignored file, and never for one git already tracks.
  if (insideRepository(dir) && (await git(dir, ["check-ignore", "-q", "--", path])) !== 0) {
    throw new HoneytokenFileError(
      `git does not ignore ${path}: a planted credential there could be committed. Add it to .gitignore first`,
    );
  }
  return path;
}

/** Opens an existing file without following a link that replaced it since `seen`. */
function openSame(path: string, seen: Stats, flags: number): number {
  const fd = openSync(path, flags | (constants.O_NOFOLLOW ?? 0));
  const now = fstatSync(fd);
  if (now.ino !== seen.ino || now.dev !== seen.dev) {
    closeSync(fd);
    throw new HoneytokenFileError(`${path} changed while it was being opened`);
  }
  return fd;
}

function readSame(path: string, seen: Stats): string {
  const fd = openSame(path, seen, constants.O_RDONLY);
  try {
    return readFileSync(fd, "latin1");
  } finally {
    closeSync(fd);
  }
}

/** Appends the decoy's lines; a file that does not exist is created for the owner alone. */
export function writeDecoyLines(path: string, values: readonly DecoyValue[]): void {
  const lines = values.map((v) => `${v.name}=${v.value}\n`).join("");
  const seen = statOf(path);
  if (seen === undefined) {
    ownerOnlyFiles(process.platform).create(path, lines);
    return;
  }
  if (seen.size + lines.length + 1 > MAX_FILE_BYTES) {
    throw new HoneytokenFileError(`${path} is too large to add to`);
  }
  const text = readSame(path, seen);
  if (text.includes("\0") || /^(?:\xff\xfe|\xfe\xff)/.test(text)) {
    throw new HoneytokenFileError(`${path} is not a plain text file (it may be UTF-16)`);
  }
  const taken = values.find((v) =>
    new RegExp(String.raw`^\s*(?:export\s+)?${v.name}\s*=`, "m").test(text),
  );
  if (taken !== undefined) throw new HoneytokenFileError(`${path} already sets ${taken.name}`);
  const fd = openSame(path, seen, constants.O_WRONLY | constants.O_APPEND);
  try {
    writeSync(fd, text === "" || text.endsWith("\n") ? lines : `\n${lines}`);
  } finally {
    closeSync(fd);
  }
}

export interface RemovedLines {
  readonly removed: number;
  /** Names whose line is there with another value: the owner changed it, so it stays. */
  readonly kept: readonly string[];
}

/**
 * Deletes the lines `NAME=value` for which `isDecoy(value)`. The file is rewritten in place, so its permissions stay.
 */
export function removeDecoyLines(
  path: string,
  names: readonly string[],
  isDecoy: (value: string) => boolean,
): RemovedLines {
  const seen = statOf(path);
  if (seen === undefined) return { removed: 0, kept: [] };
  const kept: string[] = [];
  let removed = 0;
  const lines = readSame(path, seen).split(/(?<=\n)/);
  const rest = lines.filter((line) => {
    const m = /^(\w+)=(.*?)\r?\n?$/.exec(line);
    const name = m?.[1] ?? "";
    if (!names.includes(name)) return true;
    if (isDecoy(m?.[2] ?? "")) {
      removed += 1;
      return false;
    }
    kept.push(name);
    return true;
  });
  if (removed > 0) rewriteInPlace(path, seen, rest.join(""));
  return { removed, kept };
}

/** Until the rewrite is done the new content is also in a file beside it, which an error names. */
function rewriteInPlace(path: string, seen: Stats, text: string): void {
  const bytes = Buffer.from(text, "latin1");
  const copy = `${path}.nimbus-${crypto.randomUUID()}`;
  ownerOnlyFiles(process.platform).create(copy, "");
  const fd = openSame(path, seen, constants.O_WRONLY);
  try {
    writeFileSync(copy, bytes);
    writeSync(fd, bytes, 0, bytes.length, 0);
    ftruncateSync(fd, bytes.length);
    fsyncSync(fd);
  } catch {
    throw new HoneytokenFileError(`${path} could not be rewritten; its new content is in ${copy}`);
  } finally {
    closeSync(fd);
  }
  rmSync(copy, { force: true });
}
