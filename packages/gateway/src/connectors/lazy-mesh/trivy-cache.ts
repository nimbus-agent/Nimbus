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
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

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

const KIND_REASON: Record<Exclude<EntryKind, "dir" | "file">, string> = {
  symlink: "the download contains a symbolic link",
  hardlink: "the download contains a hard-linked file",
  special: "the download contains a special file",
};

/** A reason the tree under `dir` is not plain directories and single-link files, or `null`. */
function walkRefusal(dir: string, depth: number): string | null {
  if (depth > MAX_DEPTH) return "the download is nested too deeply";
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return "the download could not be read";
  }
  for (const name of names) {
    const path = join(dir, name);
    let kind: EntryKind;
    try {
      kind = classifyEntry(lstatSync(path));
    } catch {
      return "the download could not be read";
    }
    if (kind === "dir") {
      const inner = walkRefusal(path, depth + 1);
      if (inner !== null) return inner;
    } else if (kind !== "file") {
      return KIND_REASON[kind];
    }
  }
  return null;
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** `<cacheRoot>/db` walks clean and holds both files: a database a scan can use. */
export function trivyDatabaseValid(cacheRoot: string): boolean {
  const dbDir = join(cacheRoot, DB);
  return exists(dbDir) && walkRefusal(dbDir, 0) === null && dbFilesPresent(dbDir);
}

/** Is a download due (online mode only)? Missing, unusable, or past its `NextUpdate`. */
export function trivyDatabaseDue(cacheRoot: string, nowMs: number): boolean {
  if (!trivyDatabaseValid(cacheRoot)) return true;
  const next = readNextUpdate(join(cacheRoot, DB, "metadata.json"));
  return next === undefined || next <= nowMs;
}

/** A reason a download child's `--cache-dir` must not become the shared database, or `null`. */
export function checkDownloadTree(downloadDir: string): string | null {
  if (exists(join(downloadDir, "policy"))) return "the download contains a policy directory";
  const refusal = walkRefusal(downloadDir, 0);
  if (refusal !== null) return refusal;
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

function removeQuietly(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
  readonly rename?: Rename;
}): string | null {
  const refusal = checkDownloadTree(args.downloadDir);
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

function restoreQuietly(rename: Rename, from: string, to: string): void {
  try {
    renameWithRetry(rename, from, to);
  } catch {
    // left as `db.old-<runId>`: the next recovery restores it
  }
}

function dirValid(dir: string): boolean {
  return walkRefusal(dir, 0) === null && dbFilesPresent(dir);
}

/**
 * Finishes or undoes a swap a crash interrupted: each `db.old-<runId>` is removed when the live
 * `db/` is valid, and restored (after the same walk) when the live one is missing or invalid. An
 * old copy that is itself invalid is removed. Never throws.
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
  for (const name of names.sort()) {
    const old = join(cacheRoot, name);
    if (trivyDatabaseValid(cacheRoot) || !dirValid(old)) {
      removeQuietly(old);
      continue;
    }
    if (exists(live)) removeQuietly(live);
    restoreQuietly(rename, old, live);
  }
}
