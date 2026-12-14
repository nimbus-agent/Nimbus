// Phase 12 slice 3 (Task 3.2): the sandboxed Trivy runner. Two kinds of one-shot child, both
// spawned straight through the `SandboxRunner` (I15/D10, like `iac-cost-runner.ts`), both
// `write: []` with an empty per-run home as `cwd` (their only write area), both with the I1 environment:
//  - the database download (`trivy fs --download-db-only`), only when `db/` is due and `[trivy]
//    offline` is false; network = Trivy's four OCI hosts; one egress row (I29, `trivy.db.download`)
//    appended immediately before EACH spawned attempt; after a first child that exited non-zero ONE retry against
//    ghcr.io in a fresh home; the finished download is walked and swapped in (`trivy-cache.ts`);
//  - the scan (`trivy fs <repo>`), no network, reading the binary, the shared cache (read-only) and
//    the repository; the report is read from `--output` in the home, never from stdout.
// Every call holds an in-process lock (one at a time; a second caller waits; a call nested in a holder throws), starts by
// recovering an interrupted swap and sweeping stale run dirs, and removes its run dirs after.
// `killAll()` (gateway shutdown) kills the live child and refuses every later step. `abortPass()`
// (`connector remove trivy`) kills the live child and refuses the rest of every pass already
// running or waiting, but not a later one.
import type { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NimbusTrivyToml } from "../../config/trivy-toml.ts";
import { recordTrivyDbEgress } from "../../egress/trivy-egress.ts";
import { extensionProcessEnv } from "../../extensions/spawn-env.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import type { SandboxPolicy } from "../../platform/sandbox/sandbox-policy.ts";
import type { SandboxRunner } from "../../platform/sandbox/sandbox-runner.ts";
import {
  resolveTrivyBinary,
  trivyCachePath,
  trivyDatabaseReason,
  trivyNotInstalledReason,
  trivyScanUnconfinableReason,
} from "../trivy/trivy-preflight.ts";
import {
  installTrivyDatabase,
  type Rename,
  recoverTrivyCache,
  trivyDatabaseDue,
  trivyDatabaseValid,
} from "./trivy-cache.ts";
import {
  type ChildBounds,
  type ChildOutcome,
  collectChild,
  downloadRetryable,
  outcomeReason,
  readTrivyReport,
  TRIVY_MAX_REPORT_BYTES,
  type TrivyScanResult,
  trivyDownloadArgs,
  trivyEnvExtras,
  trivyScanArgs,
} from "./trivy-child.ts";
import { deviceOf, downloadSpaceRefusal, freeBytesOf } from "./trivy-disk.ts";
import { trivyDownloadPolicy, trivyScanPolicy } from "./trivy-policy.ts";

export type { TrivyScanResult } from "./trivy-child.ts";

const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
/** Past Trivy's own `--timeout`, so its clean exit comes first. */
const SCAN_KILL_SLACK_MS = 15_000;
const DEFAULT_KILL_GRACE_MS = 3_000;
const STALE_RUN_MS = 10 * 60_000;
const STOPPING = "the gateway is stopping";
export const TRIVY_PASS_ABORTED = "the Trivy pass was aborted (the connector is being removed)";
export const TRIVY_NESTED_CALL_ERROR =
  "Trivy runner: a runner call inside exclusive() would wait for itself; use the session exclusive() passes";

export interface TrivyRunnerDeps {
  readonly db: Database;
  readonly sandbox: SandboxRunner;
  readonly paths: Pick<PlatformPaths, "sandboxDir">;
  /** Read per call, so a changed `[trivy]` section applies without a restart. */
  readonly config: () => NimbusTrivyToml;
  readonly platform?: NodeJS.Platform;
  /** Test seam; production: {@link resolveTrivyBinary}. */
  readonly resolveBinary?: (configured: string | undefined) => string | undefined;
  readonly now?: () => number;
  /** Test seam: overrides the time bound of both children. */
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly maxReportBytes?: number;
  /** Test seam; production: {@link freeBytesOf}. Asked about the cache root's real volume. */
  readonly freeBytes?: (dir: string) => number | undefined;
  /** Test seam; production: {@link deviceOf}. */
  readonly device?: (path: string) => number | undefined;
  /** Test seam for the cache swap's renames. */
  readonly rename?: Rename;
  /** Test seam (the real-binary test); production: `trivyCachePath(paths)`. */
  readonly cacheRoot?: string;
  /** Test seam (observes each child's time bound); production: {@link collectChild}. */
  readonly collect?: (child: ChildProcess, bounds: ChildBounds) => Promise<ChildOutcome>;
}

export interface TrivyDbUpdateResult {
  /** `not_due`: nothing was downloaded (fresh, or offline); `failed`: see `reason`. */
  readonly outcome: "not_due" | "updated" | "failed";
  /** A usable database is in the cache now (after a failure: the old, stale one). */
  readonly databaseReady: boolean;
  readonly reason?: string;
}

export interface TrivySession {
  updateDatabase(): Promise<TrivyDbUpdateResult>;
  scan(repoPath: string): Promise<TrivyScanResult>;
  /** Whether `abortPass()` was called after this session's pass was queued: it must write nothing. */
  isAborted(): boolean;
}

export interface TrivyRunner extends Omit<TrivySession, "isAborted"> {
  /** Runs `fn` holding the lock, so a whole pass (update, then scans) is one serialized unit. */
  exclusive<T>(fn: (session: TrivySession) => Promise<T>): Promise<T>;
  /** Kills the live child, refuses every later step, and waits for the current holder to finish. */
  killAll(): Promise<void>;
  /**
   * Kills the live child and refuses the rest of every pass running or queued now (its session's
   * `isAborted()` turns true), then waits for the holder to finish. A later pass runs normally:
   * unlike `killAll`, this is not a shutdown.
   */
  abortPass(): Promise<void>;
  /** Whether `killAll` was called: a pass that ran under it is not a completed pass. */
  isStopping(): boolean;
}

function removeRunDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // a Windows grant-release race can hold it; the next call's sweep removes it
  }
}

/** Removes run dirs older than ten minutes (a crash's leftovers). Best effort. */
function sweepStale(runRoot: string, nowMs: number): void {
  let names: string[];
  try {
    names = readdirSync(runRoot);
  } catch {
    return;
  }
  for (const name of names) {
    const dir = join(runRoot, name);
    try {
      if (nowMs - statSync(dir).mtimeMs > STALE_RUN_MS) removeRunDir(dir);
    } catch {
      // gone already
    }
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

type Attempt =
  | { readonly installed: true }
  | { readonly installed: false; readonly reason: string; readonly retry: boolean };

/** Why a step of a pass must not run: the gateway stops, or this pass was aborted. */
type Halt = () => string | null;

const newRunId = (): string => randomBytes(8).toString("hex");

export function createTrivyRunner(deps: TrivyRunnerDeps): TrivyRunner {
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? Date.now;
  const resolveBinary = deps.resolveBinary ?? ((c: string | undefined) => resolveTrivyBinary(c));
  const killGraceMs = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const cacheRoot = deps.cacheRoot ?? trivyCachePath(deps.paths);
  const runRoot = join(dirname(deps.paths.sandboxDir), "trivy-runs");
  const renameDeps = deps.rename === undefined ? {} : { rename: deps.rename };
  const live = new Set<ChildProcess>();
  let stopping = false;
  let abortEpoch = 0;
  let tail: Promise<unknown> = Promise.resolve();

  const runChild = async (
    binary: string,
    args: string[],
    policy: SandboxPolicy,
    home: string,
    envCacheDir: string,
    timeoutMs: number,
  ): Promise<ChildOutcome> => {
    let child: ChildProcess;
    try {
      child = deps.sandbox.spawn(binary, args, {
        env: extensionProcessEnv(trivyEnvExtras(home, envCacheDir)),
        policy,
        cwd: home,
        stdio: ["ignore", "pipe", "pipe"],
        // `com.nimbus.trivy.<runId>` is new on every child, so releasing its grants is safe.
        releaseGrantsOnExit: true,
      });
    } catch {
      return { code: null, failure: "spawn" };
    }
    live.add(child);
    try {
      return await (deps.collect ?? collectChild)(child, { timeoutMs, killGraceMs });
    } finally {
      live.delete(child);
    }
  };

  /** Crash leftovers first: an interrupted swap (T3), then stale run dirs. */
  const prepare = (): void => {
    recoverTrivyCache(cacheRoot, renameDeps);
    sweepStale(runRoot, now());
  };

  const failed = (reason: string): TrivyDbUpdateResult => ({
    outcome: "failed",
    databaseReady: trivyDatabaseValid(cacheRoot),
    reason,
  });

  const spaceRefusal = (): string | null =>
    downloadSpaceRefusal({
      cacheRoot,
      runRoot,
      freeBytes: deps.freeBytes ?? freeBytesOf,
      device: deps.device ?? deviceOf,
    });

  /** One spawned attempt, in its own fresh home: halt, volume and free space, row, spawn, move. */
  const downloadAttempt = async (
    binary: string,
    runId: string,
    fallback: boolean,
    halt: Halt,
  ): Promise<Attempt> => {
    const halted = halt();
    if (halted !== null) return { installed: false, reason: halted, retry: false };
    const runDir = join(runRoot, runId);
    const home = join(runDir, "home");
    const cacheDir = join(home, "cache");
    try {
      mkdirSync(cacheDir, { recursive: true });
      const space = spaceRefusal();
      if (space !== null) return { installed: false, reason: space, retry: false };
      try {
        recordTrivyDbEgress(deps.db, { runId, now: now() });
      } catch {
        return { installed: false, reason: "egress ledger unavailable", retry: false };
      }
      const policy = trivyDownloadPolicy({ runId, binary, platform });
      const args = trivyDownloadArgs(cacheDir, fallback);
      const timeout = deps.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
      const outcome = await runChild(binary, args, policy, home, cacheDir, timeout);
      const reason = outcomeReason(outcome, platform);
      if (reason !== null) {
        const retry = halt() === null && downloadRetryable(outcome, platform);
        return { installed: false, reason, retry };
      }
      const refused = installTrivyDatabase({
        cacheRoot,
        downloadDir: cacheDir,
        homeDir: home,
        runId,
        ...renameDeps,
      });
      if (refused === null) return { installed: true };
      return { installed: false, reason: `the download was refused: ${refused}`, retry: false };
    } catch {
      return { installed: false, reason: "the download could not be prepared", retry: false };
    } finally {
      removeRunDir(runDir);
    }
  };

  /** The default registry, then (only if that child ran and exited non-zero) ghcr.io once. */
  const download = async (
    binary: string,
    firstRunId: string,
    halt: Halt,
  ): Promise<TrivyDbUpdateResult> => {
    const first = await downloadAttempt(binary, firstRunId, false, halt);
    if (first.installed) return { outcome: "updated", databaseReady: true };
    if (!first.retry) return failed(first.reason);
    const second = await downloadAttempt(binary, newRunId(), true, halt);
    if (second.installed) return { outcome: "updated", databaseReady: true };
    return failed(`Trivy's database download failed: ${second.reason}`);
  };

  const updateDatabase = async (halt: Halt): Promise<TrivyDbUpdateResult> => {
    const halted = halt();
    if (halted !== null) return failed(halted);
    prepare();
    const cfg = deps.config();
    if (cfg.offline) {
      const why = trivyDatabaseReason(cacheRoot);
      return why === null ? { outcome: "not_due", databaseReady: true } : failed(why);
    }
    if (!trivyDatabaseDue(cacheRoot, now())) return { outcome: "not_due", databaseReady: true };
    const binary = resolveBinary(cfg.binary);
    if (binary === undefined) return failed(trivyNotInstalledReason(cfg.binary));
    const runId = newRunId();
    const refusal = deps.sandbox.canConfine(trivyDownloadPolicy({ runId, binary, platform }));
    if (refusal !== null) {
      return failed(`the sandbox cannot confine Trivy's database download: ${refusal}`);
    }
    mkdirSync(runRoot, { recursive: true });
    return download(binary, runId, halt);
  };

  /** Scan refusals before any spawn, or the binary and policy to run with. */
  const scanPreparation = (
    repoPath: string,
    runId: string,
  ): { readonly reason: string } | { readonly binary: string; readonly policy: SandboxPolicy } => {
    const cfg = deps.config();
    const binary = resolveBinary(cfg.binary);
    if (binary === undefined) return { reason: trivyNotInstalledReason(cfg.binary) };
    const dbReason = trivyDatabaseReason(cacheRoot);
    if (dbReason !== null) return { reason: dbReason };
    if (!isDirectory(repoPath)) return { reason: "the repository is not a directory" };
    const policy = trivyScanPolicy({
      runId,
      binary,
      cacheDir: cacheRoot,
      repo: repoPath,
      platform,
    });
    const refusal = deps.sandbox.canConfine(policy);
    if (refusal !== null) return { reason: trivyScanUnconfinableReason(refusal) };
    return { binary, policy };
  };

  const scan = async (repoPath: string, halt: Halt): Promise<TrivyScanResult> => {
    const halted = halt();
    if (halted !== null) return { ok: false, reason: halted };
    prepare();
    const runId = newRunId();
    const prep = scanPreparation(repoPath, runId);
    if ("reason" in prep) return { ok: false, reason: prep.reason };
    const runDir = join(runRoot, runId);
    const home = join(runDir, "home");
    const reportPath = join(home, "report.json");
    const timeoutSeconds = deps.config().timeoutSeconds;
    try {
      mkdirSync(home, { recursive: true });
      const args = trivyScanArgs({
        repo: repoPath,
        reportPath,
        cacheDir: cacheRoot,
        timeoutSeconds,
      });
      const timeout = deps.timeoutMs ?? timeoutSeconds * 1000 + SCAN_KILL_SLACK_MS;
      const outcome = await runChild(prep.binary, args, prep.policy, home, cacheRoot, timeout);
      const reason = outcomeReason(outcome, platform);
      if (reason !== null) return { ok: false, reason };
      return readTrivyReport(reportPath, deps.maxReportBytes ?? TRIVY_MAX_REPORT_BYTES);
    } catch {
      return { ok: false, reason: "Trivy could not be started" };
    } finally {
      removeRunDir(runDir);
    }
  };

  /** A session whose steps halt on shutdown, or once `abortPass()` runs after `epoch`. */
  const sessionFor = (epoch: number): TrivySession => {
    const isAborted = (): boolean => abortEpoch !== epoch;
    const halt: Halt = () => {
      if (stopping) return STOPPING;
      return isAborted() ? TRIVY_PASS_ABORTED : null;
    };
    return {
      updateDatabase: () => updateDatabase(halt),
      scan: (repoPath) => scan(repoPath, halt),
      isAborted,
    };
  };

  // Marks the async context of a lock holder, so a nested runner call fails fast instead of queueing
  // behind the very pass that awaits it (which would hang the pass, killAll and shutdown).
  const holding = new AsyncLocalStorage<true>();

  const exclusive = <T>(fn: (s: TrivySession) => Promise<T>): Promise<T> => {
    if (holding.getStore() === true) return Promise.reject(new Error(TRIVY_NESTED_CALL_ERROR));
    // The epoch is taken when the pass is QUEUED: an abort while it waits for the lock aborts it too.
    const session = sessionFor(abortEpoch);
    const run = tail.then(() => holding.run(true, () => fn(session)));
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const killLive = (): void => {
    for (const child of live) child.kill("SIGKILL");
  };

  const killAll = async (): Promise<void> => {
    stopping = true;
    killLive();
    await tail;
  };

  const abortPass = async (): Promise<void> => {
    abortEpoch += 1;
    killLive();
    await tail;
  };

  return {
    updateDatabase: () => exclusive((s) => s.updateDatabase()),
    scan: (repoPath) => exclusive((s) => s.scan(repoPath)),
    exclusive,
    killAll,
    abortPass,
    isStopping: () => stopping,
  };
}
