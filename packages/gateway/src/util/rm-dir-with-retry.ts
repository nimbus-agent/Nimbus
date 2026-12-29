import { rmSync } from "node:fs";
import { rm as rmAsync } from "node:fs/promises";

/** The errors Windows raises while a just-exited process still holds a handle under the dir. */
const RETRYABLE = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);
const DEFAULT_ATTEMPTS = 20;
const DEFAULT_DELAY_MS = 100;

export interface RmDirWithRetryOptions {
  readonly attempts?: number;
  readonly delayMs?: number;
  /** Injected for tests; defaults to a recursive, forced `rmSync`. */
  readonly rm?: (path: string) => void;
  /** Injected for tests; defaults to `Bun.sleepSync`. */
  readonly sleep?: (ms: number) => void;
}

export interface RmDirWithRetryAsyncOptions {
  readonly attempts?: number;
  readonly delayMs?: number;
  /** Injected for tests; defaults to a recursive, forced `fs/promises` `rm`. */
  readonly rm?: (path: string) => Promise<void>;
  /** Injected for tests; defaults to `Bun.sleep`. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Whether a failed remove is worth another attempt: a lock error, with attempts left. */
function retryable(e: unknown, attempt: number, attempts: number): boolean {
  const code = (e as { code?: unknown }).code;
  return typeof code === "string" && RETRYABLE.has(code) && attempt < attempts;
}

/**
 * Removes `path` recursively, retrying while Windows still holds a handle under it: a child
 * releases its handles a moment after it exits, and a single remove then fails EBUSY.
 *
 * The loop is ours because Bun's recursive remove IGNORES `maxRetries` / `retryDelay`, in `rmSync`
 * and in `fs/promises` `rm` alike. Any other error, or the last failed attempt, is rethrown
 * unchanged.
 */
export function rmDirWithRetry(path: string, opts: RmDirWithRetryOptions = {}): void {
  const attempts = opts.attempts ?? DEFAULT_ATTEMPTS;
  const delayMs = opts.delayMs ?? DEFAULT_DELAY_MS;
  const rm = opts.rm ?? ((p: string) => rmSync(p, { recursive: true, force: true }));
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleepSync(ms));
  for (let attempt = 1; ; attempt++) {
    try {
      rm(path);
      return;
    } catch (e) {
      if (!retryable(e, attempt, attempts)) throw e;
      sleep(delayMs);
    }
  }
}

/** {@link rmDirWithRetry} for a caller that must not block the event loop. */
export async function rmDirWithRetryAsync(
  path: string,
  opts: RmDirWithRetryAsyncOptions = {},
): Promise<void> {
  const attempts = opts.attempts ?? DEFAULT_ATTEMPTS;
  const delayMs = opts.delayMs ?? DEFAULT_DELAY_MS;
  const rm = opts.rm ?? ((p: string) => rmAsync(p, { recursive: true, force: true }));
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  for (let attempt = 1; ; attempt++) {
    try {
      await rm(path);
      return;
    } catch (e) {
      if (!retryable(e, attempt, attempts)) throw e;
      await sleep(delayMs);
    }
  }
}

/**
 * Best effort, for a run's own directory. On Windows a grant that is still being released can hold it; what is
 * left then is one empty directory, or one that a later run's sweep removes.
 */
export function removeRunDir(dir: string): void {
  try {
    rmDirWithRetry(dir, { attempts: 5, delayMs: 50 });
  } catch {
    // see above
  }
}
