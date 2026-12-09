/**
 * The `__nimbus-handshake` role's process: it sits between the MCP client (`MCPClient`, stdio) and
 * the sandbox wrapper, runs the contract-version handshake with the child, then relays raw bytes
 * both ways. Every dependency is injected, so this is tested in-process against real children;
 * `handshake-role.ts` is the thin entry that hands it the real `process`, `spawn` and `fs`.
 *
 * Sequence (design: docs/superpowers/specs/2026-12-09-extension-handshake-design.md §3):
 *   1. validate and delete the three `NIMBUS_HANDSHAKE_*` keys, spawn the inner command with
 *      stdin/stdout piped and `windowsHide: true`;
 *   2. the phase (`handshake-phase.ts`): our hello first, the role's own stdin held, the child's
 *      first line decided;
 *   3. refusal: forward nothing either way, one stderr line, the reason file when asked for, stop
 *      the child, exit 20 (`CONTRACT_HANDSHAKE_EXIT`);
 *   4. success: the bytes after the hello's LF to our stdout, the held stdin to the child, then
 *      `pipe` both ways (backpressure included) until the child's stdout ends and it exits.
 *
 * STOP ORDER — two ladders, and the role must be transparent to its parent's. Every stop starts by
 * ending the child's stdin: that is how `MCPClient` stops a direct child (the MCP SDK's
 * `StdioClientTransport.close()`), the path every MCP server honours, so a normal stop, a refusal
 * included, ends through EOF exactly as it does without this role. Then:
 *   - EOF alone (our stdin ended and no signal follows — the gateway died): `eofGraceMs` (5 s) →
 *     SIGTERM → `termGraceMs` (2 s) → SIGKILL.
 *   - A stop SIGNAL to this role (SIGTERM/SIGINT/SIGHUP), whether it came first or arrives during
 *     either grace: SIGTERM the child NOW, SIGKILL it `signalGraceMs` (1.5 s) later at most.
 * Why the second ladder exists: `close()` ends stdin, waits 2 s, SIGTERMs this role, waits 2 s and
 * SIGKILLs it. With only the EOF ladder, this role would be SIGKILLed at 4 s before it ever signalled
 * the sandbox wrapper at 5 s, and an EOF-ignoring extension would outlive the stop on Linux (bwrap's
 * `--die-with-parent` is tied to the wrapper, which nobody signalled). The signal ladder fits the
 * whole escalation inside the SDK's 2 s window. Every wait ends early on the child's exit.
 *
 * Stop and parent-end handlers belong to the phase until it succeeds (either ends the wait at
 * once); only after a successful phase do they run the stop sequence.
 */
import type { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname } from "node:path";

import { parseContractVersions } from "@nimbus-dev/registry-format";
import { CONTRACT_HANDSHAKE_EXIT, CONTRACT_VERSIONS } from "@nimbus-dev/sdk";

import {
  HANDSHAKE_DECLARED_ENV,
  HANDSHAKE_LABEL_ENV,
  HANDSHAKE_REASON_FILE_ENV,
} from "../handshake-spec.ts";
import {
  type HandshakePhaseIo,
  type HandshakePhaseResult,
  runHandshakePhase,
} from "./handshake-phase.ts";

export interface HandshakeProcessDeps {
  env: Record<string, string | undefined>;
  spawn: typeof import("node:child_process").spawn;
  parentIn: NodeJS.ReadableStream;
  parentOut: NodeJS.WritableStream;
  onStopSignal(cb: () => void): void;
  writeReasonFile(path: string, token: string): void;
  stderr(line: string): void;
  timeoutMs: number;
  stopBounds: StopBounds;
}

/**
 * `eofGraceMs`/`termGraceMs`: the EOF-only ladder. `signalGraceMs`: SIGTERM to SIGKILL once the role
 * itself got a stop signal, kept under the MCP SDK's own 2 s SIGTERM-to-SIGKILL window.
 */
export type StopBounds = { eofGraceMs: number; termGraceMs: number; signalGraceMs: number };
type ChildExit = { code: number | null; signal: NodeJS.Signals | null };
type StopSignal = "SIGTERM" | "SIGINT" | "SIGHUP";

const EXIT_USAGE = 2;
const ROLE_KEYS: ReadonlySet<string> = new Set([
  HANDSHAKE_DECLARED_ENV,
  HANDSHAKE_REASON_FILE_ENV,
  HANDSHAKE_LABEL_ENV,
]);
const noop = (): void => {};

/** The env the child gets: ours, less the role's three keys (they are wrapper-only, never the child's). */
export function handshakeChildEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !ROLE_KEYS.has(key)) out[key] = value;
  }
  return out;
}

/** SIGTERM and SIGINT everywhere; SIGHUP only off Windows, where it is not a signal a process gets. */
export function registerStopSignals(
  platform: NodeJS.Platform,
  on: (signal: StopSignal, handler: () => void) => void,
  cb: () => void,
): void {
  const signals: StopSignal[] = ["SIGTERM", "SIGINT"];
  if (platform !== "win32") signals.push("SIGHUP");
  for (const signal of signals) on(signal, cb);
}

/** The reason file lives in a gateway-owned directory; created owner-only if it is not there. */
export function writeReasonFileToDisk(path: string, token: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, token);
}

function readDeclared(raw: string | undefined): readonly string[] | null {
  if (raw === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parseContractVersions(parsed) ?? null;
  } catch {
    return null;
  }
}

function watchExit(child: ChildProcess): Promise<ChildExit> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    // A spawn that failed (no such file) emits `error` with no pid and never `exit`: there is
    // nothing running to wait for. An `error` from a live child (a failed kill) is not an exit.
    child.once("error", () => {
      if (child.pid === undefined) resolve({ code: null, signal: null });
    });
  });
}

type Wake = "exit" | "signal" | "timeout";

/** Whichever comes first: the exit, a stop signal (when one is being watched), or `ms`. */
function wake(exited: Promise<unknown>, signal: Promise<void> | null, ms: number): Promise<Wake> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), ms);
    const done = (w: Wake): void => {
      clearTimeout(timer);
      resolve(w);
    };
    // Registered first, so an exit that is already settled wins over a signal that is too.
    void exited.then(() => done("exit"));
    if (signal !== null) void signal.then(() => done("signal"));
  });
}

const NEVER = new Promise<void>(() => {});

/**
 * Stop `child` by one of the two ladders the header gives; resolves its exit code, null when a
 * signal ended it. `signalled` is the role's own stop signal: whenever it fires — before the call,
 * during the EOF grace or during the SIGTERM grace — the child is SIGTERMed now (if it was not yet)
 * and SIGKILLed no later than `signalGraceMs` after the signal.
 */
export async function stopChild(
  child: ChildProcess,
  bounds: StopBounds,
  signalled: Promise<void> = NEVER,
): Promise<number | null> {
  // No pid: the spawn failed, nothing ever ran, and its one `error` may already have fired.
  if (child.pid === undefined) return null;
  const exited = watchExit(child);
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
  // A child already gone makes the end an EPIPE; its exit is what we are waiting for anyway.
  child.stdin?.on("error", noop);
  child.stdin?.end();
  const first = await wake(exited, signalled, bounds.eofGraceMs);
  if (first !== "exit") {
    child.kill("SIGTERM");
    let second: Wake;
    if (first === "signal") {
      second = await wake(exited, null, bounds.signalGraceMs);
    } else {
      // Monotonic, like the timers it is measured against: a wall-clock step cannot move the kill.
      const termAt = performance.now();
      second = await wake(exited, signalled, bounds.termGraceMs);
      if (second === "signal") {
        // Already SIGTERMed: the kill comes at the sooner of the two deadlines.
        const left = bounds.termGraceMs - (performance.now() - termAt);
        second = await wake(exited, null, Math.max(0, Math.min(left, bounds.signalGraceMs)));
      }
    }
    if (second !== "exit") child.kill("SIGKILL");
  }
  return (await exited).code;
}

function exitCodeOf(exit: ChildExit): number {
  if (exit.signal !== null) {
    const n = (osConstants.signals as Record<string, number | undefined>)[exit.signal] ?? 0;
    return 128 + n;
  }
  return exit.code ?? 1;
}

/** Resolves when `stream` is finished, however it finished. */
function ended(stream: NodeJS.ReadableStream): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => resolve();
    stream.once("end", done);
    stream.once("close", done);
    stream.once("error", done);
  });
}

/**
 * Listen for data; the returned function stops listening AND pauses, because a flowing stream
 * with no `data` listener keeps flowing and drops what it reads. The phase calls it in the callback
 * that decides, so every later byte stays buffered in the stream for the relay (or the discard).
 */
function subscribe(stream: NodeJS.ReadableStream, cb: (b: Uint8Array) => void): () => void {
  const onData = (b: Buffer | string): void => cb(typeof b === "string" ? Buffer.from(b) : b);
  stream.on("data", onData);
  return () => {
    stream.off("data", onData);
    stream.pause();
  };
}

function flushed(out: NodeJS.WritableStream): Promise<void> {
  return new Promise((resolve) => {
    out.write(new Uint8Array(0), () => resolve());
  });
}

type Spawned = ReturnType<typeof spawnInner>;

function spawnInner(deps: HandshakeProcessDeps, command: string, args: readonly string[]) {
  return deps.spawn(command, args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: handshakeChildEnv(deps.env),
    windowsHide: true,
  });
}

async function refuse(
  child: Spawned,
  reason: string,
  deps: HandshakeProcessDeps,
  stop: Promise<void>,
  abandoned: boolean,
): Promise<number> {
  const label = deps.env[HANDSHAKE_LABEL_ENV];
  deps.stderr(
    `nimbus-gateway: handshake refused for ${label === undefined || label === "" ? "extension" : label}: ${reason}`,
  );
  // An abandoned wait has no reader left to delete the file (handshake-phase.ts), so none is written.
  const reasonFile = abandoned ? undefined : deps.env[HANDSHAKE_REASON_FILE_ENV];
  if (reasonFile !== undefined && reasonFile !== "") {
    try {
      deps.writeReasonFile(reasonFile, reason);
    } catch {
      // The stderr line above already carries the token; a missing file is the gateway's fallback.
    }
  }
  // Discard (never forward) what the child writes from here, so a child blocked on a full stdout
  // pipe can still reach its stdin-EOF handling.
  child.stdout.resume();
  // A stop signal (one that caused this refusal, or one that comes during the EOF grace) takes the
  // signal ladder: the caller is already escalating against us.
  await stopChild(child, deps.stopBounds, stop);
  return CONTRACT_HANDSHAKE_EXIT;
}

async function relay(
  child: Spawned,
  phase: HandshakePhaseResult,
  deps: HandshakeProcessDeps,
  ends: {
    exited: Promise<ChildExit>;
    childEnded: Promise<void>;
    parentEnded: Promise<void>;
    stop: Promise<void>;
  },
): Promise<number> {
  const { parentIn, parentOut } = deps;
  // Once only; the child's exit, awaited below, is the result either way. A stop signal that
  // comes after an EOF-started stop is not a second stop: `ends.stop` escalates the running one.
  let stopping = false;
  const requestStop = (): void => {
    if (stopping) return;
    stopping = true;
    void stopChild(child, deps.stopBounds, ends.stop);
  };
  if (phase.childRest.length > 0) parentOut.write(phase.childRest);
  if (phase.heldParentIn.length > 0) child.stdin.write(phase.heldParentIn);
  child.stdout.pipe(parentOut, { end: false });
  parentIn.pipe(child.stdin);
  child.stdout.resume();
  parentIn.resume();
  // Attached only now: during the phase, stop and parent end are the phase's (a refusal).
  void ends.parentEnded.then(requestStop);
  void ends.stop.then(requestStop);
  parentOut.on("error", () => {
    // `pipe` unpipes on a destination error and leaves the source paused; a child blocked writing
    // to a full stdout pipe would then never reach its EOF handling. Discard from here instead.
    child.stdout.unpipe(parentOut);
    child.stdout.resume();
    requestStop();
  });
  const [exit] = await Promise.all([ends.exited, ends.childEnded]);
  parentIn.unpipe(child.stdin);
  // Every byte the child wrote has been handed to our stdout; wait for it to be written out too.
  await flushed(parentOut);
  return exitCodeOf(exit);
}

function phaseIo(
  child: Spawned,
  parentIn: NodeJS.ReadableStream,
  ends: { childEnded: Promise<void>; parentEnded: Promise<void>; stop: Promise<void> },
): HandshakePhaseIo {
  return {
    writeChild: (b) => {
      child.stdin.write(b);
    },
    onChildData: (cb) => subscribe(child.stdout, cb),
    onParentData: (cb) => subscribe(parentIn, cb),
    childEnded: ends.childEnded,
    parentEnded: ends.parentEnded,
    stopRequested: ends.stop,
  };
}

/** Run the role over `args` (the inner command and its args). Resolves the exit code. */
export async function runHandshakeProcess(
  args: readonly string[],
  deps: HandshakeProcessDeps,
): Promise<number> {
  const declared = readDeclared(deps.env[HANDSHAKE_DECLARED_ENV]);
  if (declared === null) {
    deps.stderr(
      `nimbus-gateway: ${HANDSHAKE_DECLARED_ENV} is missing or not a valid contractVersions array`,
    );
    return EXIT_USAGE;
  }
  const [command, ...rest] = args;
  if (command === undefined) {
    deps.stderr("nimbus-gateway: the handshake role was given no command to run");
    return EXIT_USAGE;
  }
  const stop = new Promise<void>((resolve) => deps.onStopSignal(resolve));
  // Before the spawn, so an EPIPE on either pipe can never be an unhandled `error`.
  deps.parentOut.on("error", noop);
  const child = spawnInner(deps, command, rest);
  child.stdin.on("error", noop);
  const ends = {
    exited: watchExit(child),
    childEnded: ended(child.stdout),
    parentEnded: ended(deps.parentIn),
    stop,
  };
  const phase = await runHandshakePhase(phaseIo(child, deps.parentIn, ends), {
    declared,
    local: CONTRACT_VERSIONS,
    timeoutMs: deps.timeoutMs,
  });
  if (!phase.outcome.ok) return refuse(child, phase.outcome.reason, deps, stop, phase.abandoned);
  return relay(child, phase, deps, ends);
}
