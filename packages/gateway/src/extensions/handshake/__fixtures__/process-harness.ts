/**
 * Shared by the handshake process tests: an in-process
 * harness that runs `runHandshakeProcess` against a real fixture child with `PassThrough` parent
 * streams and the child's stderr piped (so a test can read its `pid=`). Test-only.
 */
import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";

import { HANDSHAKE_DECLARED_ENV } from "../../handshake-spec.ts";
import {
  type HandshakeProcessDeps,
  runHandshakeProcess,
  type StopBounds,
} from "../handshake-process.ts";

export const BOUNDS: StopBounds = { eofGraceMs: 300, termGraceMs: 300, signalGraceMs: 300 };
export const REASON_PATH = join(tmpdir(), "nimbus-handshake-test", "reason");

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Resolves the `pid=<n>` a fixture writes first to its (piped) stderr; collects the rest. */
export function watchStderr(child: ChildProcess): { pid: Promise<number>; text: () => string } {
  let text = "";
  let resolvePid = (_: number): void => {};
  const pid = new Promise<number>((r) => {
    resolvePid = r;
  });
  child.stderr?.on("data", (b: Buffer) => {
    text += b.toString("utf8");
    const m = /pid=(\d+)/.exec(text);
    if (m !== null) resolvePid(Number(m[1]));
  });
  return { pid, text: () => text };
}

/** `fixture` is `hello-child.ts`'s path, which each test file derives (import.meta stays out of here). */
export function spawnFixture(fixture: string, mode: string): ChildProcess {
  return spawn(process.execPath, [fixture, mode], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

/** Every child a harness spawned that has not exited yet. */
const live = new Set<ChildProcess>();

/**
 * For `afterEach`: SIGKILLs every harness child still running. A test that fails before its own
 * `parentIn.end()` or stop would otherwise leave a fixture waiting on stdin for the rest of the run.
 */
export function killLiveHarnessChildren(): void {
  for (const child of live) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  live.clear();
}

export function harness(
  fixture: string,
  mode: string,
  env: Record<string, string | undefined>,
  opts: { slowParentOut?: boolean; stopBounds?: StopBounds; timeoutMs?: number } = {},
) {
  const parentIn = new PassThrough();
  const out: Buffer[] = [];
  let parentOut: PassThrough | Writable;
  if (opts.slowParentOut === true) {
    // A sink like a real pipe under load: each write completes later, and a byte counts as
    // delivered only when its callback fires. A flowing PassThrough accepts pipe writes
    // synchronously, so it cannot tell a relay that awaits the flush from one that does not.
    parentOut = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        setTimeout(() => {
          out.push(chunk);
          callback();
        }, 5);
      },
    });
  } else {
    const passThrough = new PassThrough();
    passThrough.on("data", (b: Buffer) => out.push(b));
    parentOut = passThrough;
  }
  const stderr: string[] = [];
  const reasonWrites: [string, string][] = [];
  let fireStop = (): void => {};
  let watched: ReturnType<typeof watchStderr> | undefined;
  let resolveSpawned = (_: ReturnType<typeof watchStderr>): void => {};
  const spawned = new Promise<ReturnType<typeof watchStderr>>((r) => {
    resolveSpawned = r;
  });
  // The real spawn, with the child's stderr piped instead of inherited so the test can read `pid=`.
  const pipedSpawn = ((command: string, args: readonly string[], options: SpawnOptions) => {
    const child = spawn(command, args, {
      ...options,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    watched = watchStderr(child);
    resolveSpawned(watched);
    live.add(child);
    child.once("exit", () => live.delete(child));
    return child;
  }) as typeof spawn;
  const deps: HandshakeProcessDeps = {
    env: { ...process.env, ...env },
    spawn: pipedSpawn,
    parentIn,
    parentOut,
    onStopSignal: (cb) => {
      fireStop = cb;
    },
    writeReasonFile: (path, token) => {
      reasonWrites.push([path, token]);
    },
    stderr: (line) => stderr.push(line),
    timeoutMs: opts.timeoutMs ?? 2_000,
    stopBounds: opts.stopBounds ?? BOUNDS,
  };
  const code = runHandshakeProcess([process.execPath, fixture, mode], deps);
  return {
    code,
    parentIn,
    parentOut,
    out: () => Buffer.concat(out).toString("utf8"),
    outBytes: () => Buffer.concat(out),
    stderr,
    reasonWrites,
    stop: () => fireStop(),
    spawned,
    childStderr: () => watched?.text() ?? "",
  };
}

export const DECLARED = { [HANDSHAKE_DECLARED_ENV]: '["1"]' };

export async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("waitFor: timed out");
    await Bun.sleep(10); // NOSONAR S9382: a poll: each check waits for the previous one
  }
}
