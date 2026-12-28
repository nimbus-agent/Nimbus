// Phase 12 slice 3 (T3 + the Task 3.0 outcome): the gateway-owned Trivy database cache,
// `join(dirname(paths.sandboxDir), "trivy-cache")`. ONE database lives there, `db/` (`metadata.json`
// + `trivy.db`); the scan child reads the whole cache read-only. Three jobs, all synchronous:
//  - due logic: `db/` is due when its `metadata.json` is missing, unparseable, has no valid
//    `NextUpdate`, or that time has passed (or `trivy.db` is missing);
//  - the move of a finished download: an `lstat` walk of the child's cache (only directories and
//    regular files with `nlink === 1`; never a `policy/` directory, because an empty
//    `policy/content/` silently turns misconfiguration scanning off), then a two-rename swap
//    (`db` -> `db.old-<runId>`, new -> `db`; the old is renamed back if the second rename fails);
//  - recovery of a crash between the two renames, run before readiness and before the due check.
// Being synchronous, a swap can never interleave with a recovery in the same process.
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { rmDirWithRetry } from "../../util/rm-dir-with-retry.ts";

const DB = "db";
const OLD_RE = /^db\.old-[A-Za-z0-9]+$/;
const MAX_DEPTH = 8;
const RENAME_ATTEMPTS = 5;
const RENAME_BACKOFF_MS = 50;
const RETRYABLE_RENAME = new Set(["EBUSY", "EACCES", "EPERM"]);

export type Rename = (from: string, to: string) => void;

/** The `NextUpdate` instant of a `metadata.json`, or `undefined` when it cannot be read. */
export function readNextUpdate(metadataPath: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(metadataPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const next = (parsed as Record<string, unknown>)["NextUpdate"];
    if (typeof next !== "string") return undefined;
    const ms = Date.parse(next);
    return Number.isFinite(ms) ? ms : undefined;
  } catch {
    return undefined;
  }
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** `metadata.json` with a valid `NextUpdate`, and `trivy.db` a regular file. */
function dbFilesPresent(dbDir: string): boolean {
  return (
    readNextUpdate(join(dbDir, "metadata.json")) !== undefined &&
    isRegularFile(join(dbDir, "trivy.db"))
  );
}

export type EntryKind = "dir" | "file" | "symlink" | "hardlink" | "special";

/** What one `lstat` result is, for the walk. */
export function classifyEntry(st: {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
  readonly nlink: number | bigint;
}): EntryKind {
  if (st.isSymbolicLink()) return "symlink";
  if (st.isDirectory()) return "dir";
  if (!st.isFile()) return "special";
  return Number(st.nlink) === 1 ? "file" : "hardlink";
}

const KIND_PHRASE: Record<Exclude<EntryKind, "dir" | "file">, string> = {
  symlink: "contains a symbolic link",
  hardlink: "contains a hard-linked file",
  special: "contains a special file",
};

/**
 * Why `dir` itself is not a real directory, or `null`. `readdirSync` and `rename` follow a link
 * at the root, so every root walked or moved is checked: `lstat` (a symlink, and a Windows
 * junction, report as a link), then its realpath must be its own name under its parent's realpath
 * (any other reparse point that `lstat` does not report).
 */
function rootRefusal(dir: string): string | null {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) return "is a link, not a directory";
    if (!st.isDirectory()) return "is not a directory";
    if (realpathSync(dir) !== join(realpathSync(dirname(dir)), basename(dir))) {
      return "is a link, not a directory";
    }
    return null;
  } catch {
    return "could not be read";
  }
}

/** Why the tree under `dir` is not plain directories and single-link files, or `null`. */
function walkRefusal(dir: string, depth: number): string | null {
  if (depth > MAX_DEPTH) return "is nested too deeply";
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return "could not be read";
  }
  for (const name of names) {
    const path = join(dir, name);
    let kind: EntryKind;
    try {
      kind = classifyEntry(lstatSync(path));
    } catch {
      return "could not be read";
    }
    if (kind === "dir") {
      const inner = walkRefusal(path, depth + 1);
      if (inner !== null) return inner;
    } else if (kind !== "file") {
      return KIND_PHRASE[kind];
    }
  }
  return null;
}

/** The root check, then the walk below it. */
function treeRefusal(dir: string): string | null {
  return rootRefusal(dir) ?? walkRefusal(dir, 0);
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

export type TrivyDatabaseState =
  | { readonly state: "valid" }
  | { readonly state: "missing" }
  | { readonly state: "refused"; readonly why: string };

/**
 * What `<cacheRoot>/db` is: `valid` (a real directory that walks clean and holds both files),
 * `missing` (absent, or a file is absent or unreadable), or `refused` (a link, a hard-linked
 * file, a special file: placed there by something other than the runner's move).
 */
export function trivyDatabaseState(cacheRoot: string): TrivyDatabaseState {
  const dbDir = join(cacheRoot, DB);
  if (!exists(dbDir)) return { state: "missing" };
  const why = treeRefusal(dbDir);
  if (why !== null) return { state: "refused", why };
  return dbFilesPresent(dbDir) ? { state: "valid" } : { state: "missing" };
}

/** A database a scan can use. */
export function trivyDatabaseValid(cacheRoot: string): boolean {
  return trivyDatabaseState(cacheRoot).state === "valid";
}

/** Is a download due (online mode only)? Missing, unusable, or past its `NextUpdate`. */
export function trivyDatabaseDue(cacheRoot: string, nowMs: number): boolean {
  if (!trivyDatabaseValid(cacheRoot)) return true;
  const next = readNextUpdate(join(cacheRoot, DB, "metadata.json"));
  return next === undefined || next <= nowMs;
}

/**
 * A reason a download child's `--cache-dir` must not become the shared database, or `null`. The
 * child can write its home, so `homeDir` (when given) and the cache dir must be real directories:
 * a link there would make the walk and the move act on a directory the child never wrote.
 */
export function checkDownloadTree(downloadDir: string, homeDir?: string): string | null {
  for (const root of homeDir === undefined ? [downloadDir] : [homeDir, downloadDir]) {
    const why = rootRefusal(root);
    if (why !== null) return `the download ${why}`;
  }
  if (exists(join(downloadDir, "policy"))) return "the download contains a policy directory";
  const refusal = walkRefusal(downloadDir, 0);
  if (refusal !== null) return `the download ${refusal}`;
  return dbFilesPresent(join(downloadDir, DB)) ? null : "the download has no valid database";
}

/** Windows refuses a rename while another process holds a handle; retry a sharing error briefly. */
function renameWithRetry(rename: Rename, from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      if (attempt >= RENAME_ATTEMPTS || typeof code !== "string" || !RETRYABLE_RENAME.has(code)) {
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_BACKOFF_MS);
    }
  }
}

/** Removes `path`; a link (or junction) is removed itself, never followed into its target. */
function removeQuietly(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      removeLink(path);
      return;
    }
    rmDirWithRetry(path, { attempts: 5, delayMs: 50 });
  } catch {
    // a held handle on Windows; recovery removes it next time
  }
}

/**
 * Moves a finished download's `db/` into the shared cache, or returns why not (the live cache is
 * then exactly as it was). Never creates anything but `<cacheRoot>` itself and its `db` entries.
 */
export function installTrivyDatabase(args: {
  readonly cacheRoot: string;
  readonly downloadDir: string;
  readonly runId: string;
  /** The child's home (its write area), checked as a real directory too. */
  readonly homeDir?: string;
  readonly rename?: Rename;
}): string | null {
  const refusal = checkDownloadTree(args.downloadDir, args.homeDir);
  if (refusal !== null) return refusal;
  const rename = args.rename ?? renameSync;
  const live = join(args.cacheRoot, DB);
  const old = join(args.cacheRoot, `db.old-${args.runId}`);
  mkdirSync(args.cacheRoot, { recursive: true });
  const hadLive = exists(live);
  if (hadLive) {
    try {
      renameWithRetry(rename, live, old);
    } catch {
      return "the old database could not be moved aside";
    }
  }
  try {
    renameWithRetry(rename, join(args.downloadDir, DB), live);
  } catch {
    if (hadLive) restoreQuietly(rename, old, live);
    return "the new database could not be moved into place";
  }
  if (hadLive) removeQuietly(old);
  return null;
}

function removeLink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    rmdirSync(path); // a Windows directory symlink or junction
  }
}

/** Whether the restore landed; on failure the copy stays as `db.old-<runId>` for the next recovery. */
function restoreQuietly(rename: Rename, from: string, to: string): boolean {
  try {
    renameWithRetry(rename, from, to);
    return true;
  } catch {
    return false;
  }
}

function dirValid(dir: string): boolean {
  return treeRefusal(dir) === null && dbFilesPresent(dir);
}

/**
 * The `db.old-<runId>` copies, newest valid first: by `NextUpdate`, latest first (the run id is
 * random, so its name says nothing about age), then by name. An invalid copy sorts last and is never
 * read past the tree walk.
 */
function oldCopiesNewestFirst(cacheRoot: string, names: readonly string[]): string[] {
  const ranked = names.map((name) => {
    const dir = join(cacheRoot, name);
    const next = dirValid(dir) ? readNextUpdate(join(dir, "metadata.json")) : undefined;
    return { name, next: next ?? Number.NEGATIVE_INFINITY };
  });
  ranked.sort((a, b) => b.next - a.next || Number(a.name > b.name) - Number(a.name < b.name));
  return ranked.map((r) => r.name);
}

/**
 * Finishes or undoes a swap a crash interrupted: each `db.old-<runId>` is removed when the live
 * `db/` is valid, and the newest valid one (by `NextUpdate`) is restored (after the same walk) when
 * the live one is missing or invalid; the rest are then removed. If that restore fails, recovery
 * stops and keeps every copy for the next try. An old copy that is itself invalid
 * is removed. Never throws.
 */
export function recoverTrivyCache(
  cacheRoot: string,
  deps: { readonly rename?: Rename } = {},
): void {
  let names: string[];
  try {
    names = readdirSync(cacheRoot).filter((n) => OLD_RE.test(n));
  } catch {
    return;
  }
  const rename = deps.rename ?? renameSync;
  const live = join(cacheRoot, DB);
  for (const name of oldCopiesNewestFirst(cacheRoot, names)) {
    const old = join(cacheRoot, name);
    if (trivyDatabaseValid(cacheRoot) || !dirValid(old)) {
      removeQuietly(old);
      continue;
    }
    if (exists(live)) removeQuietly(live);
    // A failed restore of the newest copy stops here, so an older copy never takes its place and
    // every copy stays for the next recovery.
    if (!restoreQuietly(rename, old, live)) return;
  }
}
