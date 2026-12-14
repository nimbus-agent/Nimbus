// Phase 12 slice 3: the pure halves of the two Trivy children (Task 3.0 outcome): their exact
// arguments, their environment additions, the time bound with stderr discarded, the exit-to-reason
// mapping, and the report read. The spawning itself stays in `trivy-runner.ts`.
import type { ChildProcess } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";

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

export type TrivyScanResult =
  | { readonly ok: true; readonly report: unknown }
  | { readonly ok: false; readonly reason: string };

/**
 * Reads the `--output` report from the child's (now dead) home: a regular file, one link, at most
 * `maxBytes`, parsed into `unknown`. Never follows a link the child could have planted.
 */
export function readTrivyReport(path: string, maxBytes: number): TrivyScanResult {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return { ok: false, reason: "Trivy wrote no report" };
  }
  if (!st.isFile()) return { ok: false, reason: "Trivy's report is not a regular file" };
  if (st.nlink !== 1) return { ok: false, reason: "Trivy's report is a hard link" };
  if (st.size > maxBytes) return { ok: false, reason: "Trivy's report is too large" };
  try {
    const report: unknown = JSON.parse(readFileSync(path, "utf8"));
    return { ok: true, report };
  } catch {
    return { ok: false, reason: "Trivy's report could not be read" };
  }
}
