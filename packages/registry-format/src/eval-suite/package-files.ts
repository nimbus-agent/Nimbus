/** Reads suite and package files from disk: no symlinks, bounded sizes, one open descriptor per file. */

import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import {
  MAX_ENTRY_COUNT,
  MAX_EVAL_SUITE_FILE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_UNPACKED_BYTES,
} from "../caps.ts";
import { RegistryError } from "../errors.ts";
import { EVALS_DIR, PACKAGE_MANIFEST_FILE } from "../package-set.ts";
import { type EvalSuite, isEvalSuiteFile, parseEvalSuites, refuse } from "./suite-schema.ts";

const LOOSE_SUITE_RE = /\.eval\.json$/i;

/** lstat the `evals` directory: missing is `null`; a symlink or a non-directory is refused. */
function statEvalsDir(dir: string): boolean {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  if (st.isSymbolicLink()) refuse(EVALS_DIR, "refusing a symlink as the evals directory");
  if (!st.isDirectory()) refuse(EVALS_DIR, "evals must be a directory");
  return true;
}

/**
 * Whether `rel`, the direct `evals/` child `name`, is a suite. A name that is a suite name in any
 * letter case but not exactly `<name>.eval.json` is refused rather than silently skipped.
 */
function isSuiteChild(rel: string, name: string): boolean {
  if (isEvalSuiteFile(rel)) return true;
  if (LOOSE_SUITE_RE.test(name)) {
    refuse(rel, 'a suite file must be named exactly "<name>.eval.json"');
  }
  return false;
}

/** How one file is read: its size cap, how a refusal names it, and which error refuses it. */
interface ReadLimit {
  readonly max: number;
  readonly label: string;
  readonly kind: string;
  readonly fail: (rel: string, why: string) => never;
}

function fileSetRefuse(rel: string, why: string): never {
  throw new RegistryError("ERR_REGISTRY_PACKAGE_FILE_SET", `${rel}: ${why}`);
}

const SUITE_LIMIT: ReadLimit = {
  max: MAX_EVAL_SUITE_FILE_BYTES,
  label: "suite file",
  kind: "an eval suite",
  fail: refuse,
};
const MANIFEST_LIMIT: ReadLimit = {
  max: MAX_MANIFEST_BYTES,
  label: "manifest",
  kind: "a package file",
  fail: fileSetRefuse,
};
const PACKAGE_FILE_LIMIT: ReadLimit = {
  max: MAX_UNPACKED_BYTES,
  label: "package file",
  kind: "a package file",
  fail: fileSetRefuse,
};

/** Read one suite file after lstat checks; the size is checked before any read. */
function readSuiteFile(dir: string, name: string): { file: string; bytes: Uint8Array } | null {
  const rel = `${EVALS_DIR}/${name}`;
  if (!isSuiteChild(rel, name)) return null;
  return { file: rel, bytes: readNoFollow(join(dir, name), rel, SUITE_LIMIT) };
}

const NO_FOLLOW_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * Read at most `size` bytes from `fd` into a `size + 1` buffer, looping until EOF. A byte past
 * `size` means the file grew after the fstat that sized (and capped) it: `onOverflow` refuses it,
 * so no read ever overshoots the cap checked from that fstat. A file that shrank yields fewer bytes.
 */
export function readExactly(fd: number, size: number, onOverflow: () => never): Uint8Array {
  const buf = new Uint8Array(size + 1);
  let got = 0;
  for (;;) {
    const n = readSync(fd, buf, got, buf.length - got, null);
    if (n === 0) return buf.subarray(0, got);
    got += n;
    if (got > size) onOverflow();
  }
}

/**
 * The path, lstat'ed after the open, must be a regular file with the descriptor's own device and
 * inode: a symlink (followed by a Windows open) or a file swapped in after the open is refused.
 */
function assertPathIsDescriptor(
  full: string,
  st: BigIntStats,
  rel: string,
  limit: ReadLimit,
): void {
  const now = lstatSync(full, { bigint: true });
  if (now.isSymbolicLink()) limit.fail(rel, `refusing a symlink as ${limit.kind}`);
  if (!now.isFile()) limit.fail(rel, `${limit.kind} must be a regular file`);
  if (now.dev !== st.dev || now.ino !== st.ino) {
    limit.fail(rel, `${limit.kind} changed while it was opened`);
  }
}

/**
 * Open first (`O_NOFOLLOW` refuses a symlink on POSIX), then classify, size-check and read through
 * that ONE descriptor. Where `O_NOFOLLOW` does not exist (Windows) the path is lstat'ed AFTER the
 * open and must be a regular file that is the very file the descriptor holds — so neither a
 * symlink nor a file swapped in between is ever the one read.
 */
function readNoFollow(full: string, rel: string, limit: ReadLimit): Uint8Array {
  let fd: number;
  try {
    fd = openSync(full, NO_FOLLOW_OPEN_FLAGS);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") {
      limit.fail(rel, `refusing a symlink as ${limit.kind}`);
    }
    throw err;
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) limit.fail(rel, `${limit.kind} must be a regular file`);
    assertPathIsDescriptor(full, st, rel, limit);
    if (st.size > BigInt(limit.max)) {
      limit.fail(rel, `${limit.label} is too large (over ${limit.max} bytes)`);
    }
    const size = Number(st.size);
    return readExactly(fd, size, () =>
      limit.fail(rel, `${limit.label} grew while it was read (over ${size} bytes)`),
    );
  } finally {
    closeSync(fd);
  }
}

/** The suites under `<packageDir>/evals`: direct children only; a symlink or non-file suite is refused. */
export function loadEvalSuites(packageDir: string): EvalSuite[] {
  const dir = join(packageDir, EVALS_DIR);
  if (!statEvalsDir(dir)) return [];
  const files: { file: string; bytes: Uint8Array }[] = [];
  for (const name of readdirSync(dir)) {
    const f = readSuiteFile(dir, name);
    if (f !== null) files.push(f);
  }
  return parseEvalSuites(files);
}

const UNSAFE_SEGMENTS: ReadonlySet<string> = new Set(["", ".", ".."]);

/** A `/`-separated path that stays inside the package: no `\`, no empty, `.` or `..` segment. */
function assertPackageRelative(rel: string): void {
  if (rel.includes("\\") || rel.split("/").some((seg) => UNSAFE_SEGMENTS.has(seg))) {
    fileSetRefuse(JSON.stringify(rel), "not a /-separated package-relative path");
  }
}

function limitFor(rel: string): ReadLimit {
  if (isEvalSuiteFile(rel)) return SUITE_LIMIT;
  return rel === PACKAGE_MANIFEST_FILE ? MANIFEST_LIMIT : PACKAGE_FILE_LIMIT;
}

/**
 * Read each of `files` (package-relative, `/`-separated; normally `listPackageFiles(dir)`) ONCE,
 * through one no-follow descriptor per file: a symlink or a non-regular file is refused, a suite
 * is held to `MAX_EVAL_SUITE_FILE_BYTES`, the manifest to `MAX_MANIFEST_BYTES`, and all of them
 * together to `MAX_UNPACKED_BYTES` and `MAX_ENTRY_COUNT` files. Everything a caller derives from a
 * package (manifest, suites, digest) comes from this one map, so no file can differ between uses.
 */
export function readEvalPackageFiles(
  dir: string,
  files: readonly string[],
): Map<string, Uint8Array> {
  if (files.length > MAX_ENTRY_COUNT) {
    fileSetRefuse(dir, `${files.length} files; at most ${MAX_ENTRY_COUNT} are allowed`);
  }
  const seen = new Set<string>();
  for (const rel of files) {
    assertPackageRelative(rel);
    if (seen.has(rel)) fileSetRefuse(rel, "duplicate file entry");
    seen.add(rel);
  }
  const out = new Map<string, Uint8Array>();
  let used = 0;
  for (const rel of files) {
    const limit = limitFor(rel);
    const max = Math.min(limit.max, MAX_UNPACKED_BYTES - used);
    const bytes = readNoFollow(join(dir, ...rel.split("/")), rel, { ...limit, max });
    used += bytes.byteLength;
    out.set(rel, bytes);
  }
  return out;
}

/**
 * The suites among already-read package files (`readEvalPackageFiles`), with `loadEvalSuites`'s
 * rules: only direct `evals/<name>.eval.json` children are suites, a wrong-case suite name is
 * refused, and so is a directory named like a suite (it shows up as a path beneath it).
 */
export function evalSuitesFromFiles(files: ReadonlyMap<string, Uint8Array>): EvalSuite[] {
  const suites: { file: string; bytes: Uint8Array }[] = [];
  const prefix = `${EVALS_DIR}/`;
  for (const [rel, bytes] of files) {
    if (!rel.startsWith(prefix)) continue;
    const rest = rel.slice(prefix.length);
    const slash = rest.indexOf("/");
    const name = slash === -1 ? rest : rest.slice(0, slash);
    const child = `${prefix}${name}`;
    if (child !== rel) {
      if (LOOSE_SUITE_RE.test(name)) refuse(child, `${SUITE_LIMIT.kind} must be a regular file`);
      continue;
    }
    if (isSuiteChild(rel, name)) suites.push({ file: rel, bytes });
  }
  return parseEvalSuites(suites);
}
