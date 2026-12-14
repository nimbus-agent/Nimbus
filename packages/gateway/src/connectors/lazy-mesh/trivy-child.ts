// Phase 12 slice 3: the pure halves of the two Trivy children (Task 3.0 outcome): their exact
// arguments, their environment additions, the time bound with stderr discarded, the exit-to-reason
// mapping, and the report read. The spawning itself stays in `trivy-runner.ts`.
import type { ChildProcess } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";

/** Trivy does not fall back from mirror.gcr.io by itself (Task 3.0): the runner's one retry. */
export const TRIVY_FALLBACK_DB_REPOSITORY = "ghcr.io/aquasecurity/trivy-db:2";
export const TRIVY_MAX_REPORT_BYTES = 64 * 1024 * 1024;
const SECCOMP_EXIT = 159;

const QUIET = ["--no-progress", "--quiet", "--skip-version-check", "--disable-telemetry"];

/** `trivy fs --download-db-only` into `cacheDir`; the retry names the ghcr.io repository. */
export function trivyDownloadArgs(cacheDir: string, fallback: boolean): string[] {
  const args = ["fs", "--download-db-only", "--cache-dir", cacheDir, ...QUIET];
  if (fallback) args.push("--db-repository", TRIVY_FALLBACK_DB_REPOSITORY);
  return args;
}

/** One offline scan of `repo` reading the shared cache, the report written to `reportPath`. */
export function trivyScanArgs(args: {
  readonly repo: string;
  readonly reportPath: string;
  readonly cacheDir: string;
  readonly timeoutSeconds: number;
}): string[] {
  return [
    "fs",
    args.repo,
    "--scanners",
    "vuln,misconfig",
    "--format",
    "json",
    "--output",
    args.reportPath,
    "--cache-dir",
    args.cacheDir,
    "--cache-backend",
    "memory",
    "--skip-db-update",
    "--skip-java-db-update",
    "--skip-check-update",
    "--offline-scan",
    "--skip-version-check",
    "--disable-telemetry",
    "--no-progress",
    "--quiet",
    "--timeout",
    `${args.timeoutSeconds}s`,
  ];
}

/** Every home and temp variable is the empty per-run home; `TRIVY_CACHE_DIR` is the `--cache-dir`. */
export function trivyEnvExtras(home: string, cacheDir: string): Record<string, string> {
  return {
    HOME: home,
    XDG_CACHE_HOME: home,
    XDG_CONFIG_HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TMPDIR: home,
    TMP: home,
    TEMP: home,
    TRIVY_CACHE_DIR: cacheDir,
  };
}

export interface ChildOutcome {
  readonly code: number | null;
  readonly failure?: "spawn" | "timeout";
}

export interface ChildBounds {
  readonly timeoutMs: number;
  readonly killGraceMs: number;
}

/** Waits for the child under the time bound: SIGTERM, then SIGKILL after the grace. Output is discarded. */
export function collectChild(child: ChildProcess, bounds: ChildBounds): Promise<ChildOutcome> {
  return new Promise((resolve) => {
    let failure: ChildOutcome["failure"];
    let done = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      failure = "timeout";
      child.kill("SIGTERM");
      escalation = setTimeout(() => {
        if (!done) child.kill("SIGKILL");
      }, bounds.killGraceMs);
    }, bounds.timeoutMs);
    const finish = (code: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (escalation !== undefined) clearTimeout(escalation);
      resolve(failure === undefined ? { code } : { code, failure });
    };
    // Both pipes are drained so a full pipe never stalls the child, and never read: stderr can
    // echo paths and file content, and the report comes from `--output`, never stdout.
    child.stdout?.on("data", () => undefined);
    child.stderr?.on("data", () => undefined);
    child.on("error", () => {
      failure ??= "spawn";
      finish(null);
    });
    child.on("close", (code: number | null) => finish(code));
  });
}

/** Why a finished child failed, or `null` for a clean exit. Never carries the child's output. */
export function outcomeReason(o: ChildOutcome, platform: NodeJS.Platform): string | null {
  if (o.failure === "spawn") return "Trivy could not be started";
  if (o.failure === "timeout") return "Trivy did not finish in time";
  if (o.code === SECCOMP_EXIT && platform === "linux") {
    return "Trivy was stopped by the Linux sandbox (seccomp)";
  }
  if (o.code === null) return "Trivy was stopped";
  if (o.code !== 0) return `Trivy exited with code ${o.code}`;
  return null;
}

/**
 * Retry the download (against ghcr.io) only after a child that RAN and exited non-zero: not after a
 * spawn failure (the binary would not start again), a timeout or a kill, or the seccomp exit.
 */
export function downloadRetryable(o: ChildOutcome, platform: NodeJS.Platform): boolean {
  if (o.failure !== undefined || o.code === null || o.code === 0) return false;
  return !(o.code === SECCOMP_EXIT && platform === "linux");
}

export type TrivyScanResult =
  | { readonly ok: true; readonly report: unknown }
  | { readonly ok: false; readonly reason: string };

/**
 * BigInt stats: a Windows file id (and some POSIX inodes) is past 2^53, where two numbers could
 * round to the same value and two files would compare as one.
 */
interface FileFacts {
  isFile(): boolean;
  readonly nlink: bigint;
  readonly size: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
}

const BIGINT = { bigint: true } as const;

/** Test seam for the fd's facts; production: `fstatSync(fd, { bigint: true })`. */
export interface ReportIo {
  readonly fstat?: (fd: number) => FileFacts;
}

/**
 * `O_NOFOLLOW` and `O_NONBLOCK` where the platform has them (POSIX): the open never follows a link,
 * and a FIFO swapped in after the `lstat` cannot block the gateway. Windows has neither and no
 * FIFO in the file system; it relies on the `lstat` before the open and the identity check after.
 */
const OPEN_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

function factsRefusal(st: FileFacts, maxBytes: number): string | null {
  if (!st.isFile()) return "Trivy's report is not a regular file";
  if (st.nlink !== 1n) return "Trivy's report is a hard link";
  if (st.size > BigInt(maxBytes)) return "Trivy's report is too large";
  return null;
}

/**
 * Reads at most `limit + 1` bytes from `fd` (`limit` = the fstat size, already within the cap), so
 * a file holding more than its fstat said is refused rather than read past the bound.
 */
function readBounded(fd: number, limit: number): Buffer | undefined {
  const buf = Buffer.alloc(limit + 1);
  let total = 0;
  for (;;) {
    const n = readSync(fd, buf, total, buf.length - total, null);
    if (n === 0) break;
    total += n;
    if (total > limit) return undefined;
  }
  return buf.subarray(0, total);
}

/**
 * The fd is the only thing read, and it is trusted only once it is the very file the `lstat` saw
 * (same dev and inode), so a swap between the `lstat` and the open is refused here.
 */
function parseFromFd(fd: number, seen: FileFacts, maxBytes: number, io: ReportIo): TrivyScanResult {
  const st = io.fstat === undefined ? fstatSync(fd, BIGINT) : io.fstat(fd);
  if (st.dev !== seen.dev || st.ino !== seen.ino) {
    return { ok: false, reason: "Trivy's report changed while it was opened" };
  }
  const refusal = factsRefusal(st, maxBytes);
  if (refusal !== null) return { ok: false, reason: refusal };
  const bytes = readBounded(fd, Number(st.size));
  if (bytes === undefined) return { ok: false, reason: "Trivy's report is too large" };
  const report: unknown = JSON.parse(bytes.toString("utf8"));
  return { ok: true, report };
}

/** The `lstat` of the report path: missing, or refused unless a regular, singly-linked file in the cap. */
function lstatReport(
  path: string,
  maxBytes: number,
): { ok: true; facts: FileFacts } | { ok: false; reason: string } {
  let facts: FileFacts;
  try {
    facts = lstatSync(path, BIGINT);
  } catch {
    return { ok: false, reason: "Trivy wrote no report" };
  }
  const refusal = factsRefusal(facts, maxBytes);
  return refusal === null ? { ok: true, facts } : { ok: false, reason: refusal };
}

/**
 * Reads the `--output` report from the child's (now dead) home. The `lstat` refuses anything but a
 * regular file with one link within `maxBytes` BEFORE the open: a FIFO there would block the
 * gateway's synchronous open, and a link is never followed. The path is then opened ONCE
 * (`O_NOFOLLOW | O_NONBLOCK` where available) and everything after reads that fd: its `fstat` must
 * be the same dev and inode as the `lstat`, a regular file, one link, within the cap, and the read
 * is bounded. The window between the `lstat` and the open is closed by that re-check on the fd.
 */
export function readTrivyReport(
  path: string,
  maxBytes: number,
  io: ReportIo = {},
): TrivyScanResult {
  const seen = lstatReport(path, maxBytes);
  if (!seen.ok) return seen;
  let fd: number;
  try {
    fd = openSync(path, OPEN_FLAGS);
  } catch {
    return { ok: false, reason: "Trivy wrote no report" };
  }
  try {
    return parseFromFd(fd, seen.facts, maxBytes, io);
  } catch {
    return { ok: false, reason: "Trivy's report could not be read" };
  } finally {
    closeSync(fd);
  }
}
