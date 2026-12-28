/** Spawns the gateway's `__nimbus-eval` role with a wall clock and bounded pipes. */

import type { EvalCliDeps, EvalSpawnResult } from "./types.ts";

export const EVAL_ROLE_STDOUT_MAX_BYTES = 8 * 1024 * 1024;
export const EVAL_ROLE_STDERR_KEEP_BYTES = 64 * 1024;
export const EVAL_ROLE_WALL_CLOCK_MS = 12 * 60 * 1000;

const EVAL_ROLE_PIPE_GRACE_MS = 2000;

/** Where a pipe reader puts what it reads; each strategy bounds what it retains. */
export interface ByteKeeper {
  push(chunk: Uint8Array): void;
  /** Bytes currently held. */
  retained(): number;
  overflowed(): boolean;
  bytes(): Uint8Array;
}

function concatChunks(chunks: readonly Uint8Array[], size: number): Uint8Array {
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return all;
}

/** Keeps the first bytes; calls `onOverflow` once past `max` and retains nothing after that. */
export function firstBytesKeeper(max: number, onOverflow: () => void): ByteKeeper {
  const chunks: Uint8Array[] = [];
  let size = 0;
  let over = false;
  return {
    push(chunk) {
      if (over) return;
      chunks.push(chunk);
      size += chunk.byteLength;
      if (size > max) {
        over = true;
        onOverflow();
      }
    },
    retained: () => size,
    overflowed: () => over,
    bytes: () => concatChunks(chunks, size),
  };
}

/**
 * Keeps a rolling tail of `max` bytes, dropping whole leading chunks as it reads, so it never
 * holds more than `max` plus one chunk however long the stream runs.
 */
export function lastBytesKeeper(max: number): ByteKeeper {
  const chunks: Uint8Array[] = [];
  let size = 0;
  return {
    push(chunk) {
      chunks.push(chunk);
      size += chunk.byteLength;
      for (let head = chunks[0]; head !== undefined; head = chunks[0]) {
        if (chunks.length === 1 || size - head.byteLength < max) break;
        chunks.shift();
        size -= head.byteLength;
      }
    },
    retained: () => size,
    overflowed: () => false,
    bytes: () => {
      const all = concatChunks(chunks, size);
      return all.byteLength > max ? all.subarray(all.byteLength - max) : all;
    },
  };
}

/**
 * Reads a pipe into `keeper` to its end, or until `stop` settles (the child has exited and a
 * grandchild may still hold the pipe open), then cancels the reader.
 */
export async function readCapped(
  stream: ReadableStream<Uint8Array>,
  keeper: ByteKeeper,
  stop: Promise<void>,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const stopped = stop.then(() => "stop" as const);
  for (;;) {
    const r = await Promise.race([reader.read(), stopped]);
    if (r === "stop") {
      reader.cancel().catch(() => {});
      break;
    }
    if (r.done) break;
    keeper.push(r.value);
  }
  return keeper.bytes();
}

type RoleProcess = ReturnType<typeof Bun.spawn>;

/** Every timer a spawn arms, cleared together when the spawn returns. */
interface SpawnClock {
  timedOut: boolean;
  readonly timers: ReturnType<typeof setTimeout>[];
}

function startRole(cmd: string[], cwd: string | undefined): RoleProcess | EvalSpawnResult {
  try {
    return Bun.spawn(cmd, {
      ...(cwd === undefined ? {} : { cwd }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
  } catch (e) {
    const msg = `could not start the gateway: ${e instanceof Error ? e.message : String(e)}`;
    return {
      code: null,
      stdout: new Uint8Array(),
      stderr: new TextEncoder().encode(msg),
      timedOut: false,
    };
  }
}

function arm(clock: SpawnClock, ms: number, fn: () => void): void {
  clock.timers.push(setTimeout(fn, ms));
}

/** SIGKILL, unless the child already exited (a kill after exit could reach a reused pid). */
function hardKill(proc: RoleProcess): void {
  if (proc.exitCode === null && proc.signalCode === null) proc.kill(9);
}

/** Terminate, then kill hard if the child is still there after the grace. */
function killWithGrace(proc: RoleProcess, clock: SpawnClock, graceMs: number): void {
  proc.kill();
  arm(clock, graceMs, () => hardKill(proc));
}

/** On the wall-clock deadline: terminate, then kill hard if the child is still there after the grace. */
function armWallClock(proc: RoleProcess, clock: SpawnClock, timeoutMs: number, graceMs: number) {
  arm(clock, timeoutMs, () => {
    clock.timedOut = true;
    killWithGrace(proc, clock, graceMs);
  });
}

/**
 * The child's exit code, or null once a final deadline (past the hard kill and its grace) passes
 * without an exit, so the CLI can never block forever on a child the OS would not reap.
 */
function exitedOrAbandoned(
  proc: RoleProcess,
  clock: SpawnClock,
  finalMs: number,
): Promise<number | null> {
  return new Promise((resolve) => {
    arm(clock, finalMs, () => {
      // Abandoned: the CLI must not stay alive waiting on a child the OS would not reap.
      proc.unref();
      resolve(null);
    });
    proc.exited.then(resolve, () => resolve(null));
  });
}

/** Once the child has gone, the readers get `graceMs` to drain before they are cancelled. */
function graceAfter(exited: Promise<unknown>, clock: SpawnClock, graceMs: number): Promise<void> {
  return exited.then(() => new Promise<void>((r) => arm(clock, graceMs, r)));
}

export async function spawnEvalRoleWithGrace(
  cmd: string[],
  cwd: string | undefined,
  timeoutMs: number,
  graceMs: number,
): Promise<EvalSpawnResult> {
  const proc = startRole(cmd, cwd);
  if (!("pid" in proc)) return proc;
  const clock: SpawnClock = { timedOut: false, timers: [] };
  try {
    armWallClock(proc, clock, timeoutMs, graceMs);
    const exited = exitedOrAbandoned(proc, clock, timeoutMs + 3 * graceMs);
    // A grandchild may still hold the pipes after the child exits: the readers stop after a grace.
    const stop = graceAfter(exited, clock, graceMs);
    const [stdout, stderr, code] = await Promise.all([
      readCapped(
        proc.stdout as ReadableStream<Uint8Array>,
        firstBytesKeeper(EVAL_ROLE_STDOUT_MAX_BYTES, () => killWithGrace(proc, clock, graceMs)),
        stop,
      ),
      readCapped(
        proc.stderr as ReadableStream<Uint8Array>,
        lastBytesKeeper(EVAL_ROLE_STDERR_KEEP_BYTES),
        stop,
      ),
      exited,
    ]);
    return { code, stdout, stderr, timedOut: clock.timedOut };
  } finally {
    for (const t of clock.timers) clearTimeout(t);
  }
}

export const spawnEvalRole: EvalCliDeps["spawnRole"] = (cmd, cwd, timeoutMs) =>
  spawnEvalRoleWithGrace(cmd, cwd, timeoutMs, EVAL_ROLE_PIPE_GRACE_MS);
