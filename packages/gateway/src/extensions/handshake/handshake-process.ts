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
 * STOP ORDER: end the child's stdin → `eofGraceMs` (5 s) → SIGTERM → `termGraceMs` (2 s) → SIGKILL,
 * then await the exit. Stdin first because that is how `MCPClient` stops a direct child today, and
 * the path every MCP server honours: the normal stop, a refusal included, ends through EOF exactly
 * as it does without this role. Only a child that ignores EOF reaches a signal, and there the
 * sandbox wrapper's own signal handling (which does not kill ITS child) is the same pre-existing
 * gap as today; this role does not change it.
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

export type StopBounds = { eofGraceMs: number; termGraceMs: number };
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

function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void p.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Stop `child` in the order the header gives; resolves its exit code, null when a signal ended it. */
export async function stopChild(child: ChildProcess, bounds: StopBounds): Promise<number | null> {
  // No pid: the spawn failed, nothing ever ran, and its one `error` may already have fired.
  if (child.pid === undefined) return null;
  const exited = watchExit(child);
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
  // A child already gone makes the end an EPIPE; its exit is what we are waiting for anyway.
  child.stdin?.on("error", noop);
  child.stdin?.end();
  if (!(await settlesWithin(exited, bounds.eofGraceMs))) {
    child.kill("SIGTERM");
    if (!(await settlesWithin(exited, bounds.termGraceMs))) child.kill("SIGKILL");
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

async function refuse(child: Spawned, reason: string, deps: HandshakeProcessDeps): Promise<number> {
  const label = deps.env[HANDSHAKE_LABEL_ENV];
  deps.stderr(
    `nimbus-gateway: handshake refused for ${label === undefined || label === "" ? "extension" : label}: ${reason}`,
  );
  const reasonFile = deps.env[HANDSHAKE_REASON_FILE_ENV];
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
  await stopChild(child, deps.stopBounds);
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
  // Once only; the child's exit, awaited below, is the result either way.
  let stopping = false;
  const requestStop = (): void => {
    if (stopping) return;
    stopping = true;
    void stopChild(child, deps.stopBounds);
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
  parentOut.on("error", requestStop);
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
  if (!phase.outcome.ok) return refuse(child, phase.outcome.reason, deps);
  return relay(child, phase, deps, ends);
}
