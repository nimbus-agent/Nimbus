import { dlopen, FFIType, ptr } from "bun:ffi";
import { type ChildProcess, spawn } from "node:child_process";

import { extensionProcessEnv } from "../extensions/spawn-env.ts";
import { selfSpawn } from "./runtime-layout.ts";

/**
 * A background gateway on Windows takes one console with no window, and every child shares it.
 *
 * Why. `nimbus start` launches the gateway detached, which on Windows means it has no console at
 * all. A console program started by such a process is given a new console unless the launch
 * carries `CREATE_NO_WINDOW`, and `windowsHide: true` only becomes that flag when the launch
 * inherits no stream: with one inherited stream (the MCP library's `stderr: "inherit"`, the sandbox
 * wrapper's `stdio: "inherit"`) the child gets a real console that is merely asked to hide. With
 * Windows Terminal as the default terminal that console was shown: a terminal window on every
 * start. Fixing each launch would miss the ones in dependencies, so the gateway gets a console
 * instead, and a child of a process that has a console shares it whatever its launch says.
 *
 * How. `AllocConsole` would make the same hidden-but-real console. So a holder (this executable in
 * its `__nimbus-console-holder` role) is started with no inherited stream, which does carry
 * `CREATE_NO_WINDOW`; the gateway attaches to the holder's console and lets the holder go. The
 * console lives on because the gateway is attached to it.
 *
 * This is about windows, not confinement: a sandboxed child is kept off this console by the helper
 * (`src-native/sandbox-helper-win32/main.c`). Nothing here can stop a start. Every failure is one
 * warning line and the gateway runs as it did before.
 */

/** The four console calls this needs, so a test can stand in for `kernel32.dll`. */
export interface ConsoleKernel {
  /** How many processes are on this process's console; 0 means it has none. */
  consoleProcessCount(): number;
  /** True when this process's console has a window. */
  hasConsoleWindow(): boolean;
  attachConsole(pid: number): boolean;
  freeConsole(): void;
}

type DlopenLike = (
  name: string,
  symbols: Record<string, { args: readonly FFIType[]; returns: FFIType }>,
) => { symbols: Record<string, (...args: never[]) => unknown> };

/** Binds the console calls. Throws where `kernel32.dll` cannot be opened; the caller catches. */
export function openConsoleKernel(
  open: DlopenLike = dlopen as unknown as DlopenLike,
): ConsoleKernel {
  const k = open("kernel32.dll", {
    GetConsoleProcessList: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
    GetConsoleWindow: { args: [], returns: FFIType.u64 },
    AttachConsole: { args: [FFIType.u32], returns: FFIType.i32 },
    FreeConsole: { args: [], returns: FFIType.i32 },
  }).symbols as unknown as {
    GetConsoleProcessList: (list: unknown, count: number) => number;
    GetConsoleWindow: () => number | bigint;
    AttachConsole: (pid: number) => number;
    FreeConsole: () => number;
  };
  return {
    consoleProcessCount: () => {
      const list = new Uint32Array(8);
      return k.GetConsoleProcessList(ptr(list), list.length);
    },
    hasConsoleWindow: () => BigInt(k.GetConsoleWindow()) !== 0n,
    attachConsole: (pid) => k.AttachConsole(pid) !== 0,
    freeConsole: () => {
      k.FreeConsole();
    },
  };
}

/** The part of the holder process this module uses. */
export type HolderProcess = Pick<ChildProcess, "pid" | "stdin" | "stdout" | "once" | "kill">;

/** No stream is inherited, so the launch carries CREATE_NO_WINDOW: a console with no window. */
export function spawnHolder(spawnImpl: typeof spawn = spawn): HolderProcess {
  const { command, args } = selfSpawn("consoleHolder");
  return spawnImpl(command, args, {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
    // The scoped child environment: nothing of the gateway's own (a passphrase descriptor, tokens).
    env: extensionProcessEnv({}),
  });
}

export type WindowlessConsoleOutcome = "not_windows" | "has_console" | "attached" | "failed";

export interface WindowlessConsoleDeps {
  readonly platform: NodeJS.Platform;
  readonly openKernel: () => ConsoleKernel;
  readonly spawnHolder: () => HolderProcess;
  /** How long the holder has to say it is ready. */
  readonly readyTimeoutMs: number;
  readonly warn: (line: string) => void;
}

/** Less than the CLI waits for the gateway (60 s), so a stuck holder never looks like a stuck start. */
export const HOLDER_READY_TIMEOUT_MS = 10_000;

const DEFAULT_DEPS: WindowlessConsoleDeps = {
  platform: process.platform,
  openKernel: () => openConsoleKernel(),
  spawnHolder: () => spawnHolder(),
  readyTimeoutMs: HOLDER_READY_TIMEOUT_MS,
  warn: (line) => {
    process.stderr.write(`${line}\n`);
  },
};

/** Resolves once the holder wrote anything; rejects if it failed, left, or took too long. */
function holderReady(holder: HolderProcess, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`the console holder was not ready after ${String(timeoutMs)} ms`));
    }, timeoutMs);
    const settle = (finish: () => void): void => {
      clearTimeout(timer);
      finish();
    };
    holder.once("error", (e: Error) => settle(() => reject(e)));
    holder.once("exit", () => settle(() => reject(new Error("the console holder exited early"))));
    if (holder.stdout === null) {
      settle(() => reject(new Error("the console holder has no stdout")));
      return;
    }
    // Kept after it has settled: an error event nobody listens to would end the gateway.
    holder.stdout.on("error", (e: Error) => settle(() => reject(e)));
    holder.stdin?.on("error", () => {});
    holder.stdout.once("data", () => settle(resolve));
  });
}

/** Lets the holder leave: closing its stdin is its signal, and the kill covers one that ignores it. */
function releaseHolder(holder: HolderProcess): void {
  try {
    holder.stdin?.end();
    holder.kill();
  } catch {
    // Already gone.
  }
}

async function attachToHolder(
  kernel: ConsoleKernel,
  deps: WindowlessConsoleDeps,
): Promise<WindowlessConsoleOutcome> {
  const holder = deps.spawnHolder();
  try {
    await holderReady(holder, deps.readyTimeoutMs);
    const pid = holder.pid;
    if (pid === undefined || !kernel.attachConsole(pid)) {
      deps.warn("[gateway] could not attach to a console with no window; child windows may show");
      return "failed";
    }
    if (kernel.consoleProcessCount() === 0 || kernel.hasConsoleWindow()) {
      // Not what was asked for: leave it, so the gateway is exactly as it was before.
      kernel.freeConsole();
      deps.warn("[gateway] the console taken at start is missing or has a window; released it");
      return "failed";
    }
    return "attached";
  } finally {
    releaseHolder(holder);
  }
}

/**
 * Called once, from the gateway role in `index.ts`, before the gateway's module graph is imported
 * and so before anything can start a child. Never throws and never rejects.
 */
export async function ensureWindowlessConsole(
  overrides: Partial<WindowlessConsoleDeps> = {},
): Promise<WindowlessConsoleOutcome> {
  const deps = { ...DEFAULT_DEPS, ...overrides };
  if (deps.platform !== "win32") return "not_windows";
  try {
    const kernel = deps.openKernel();
    // Started in a terminal, or by a launcher that already gave it a console with no window.
    if (kernel.consoleProcessCount() > 0) return "has_console";
    return await attachToHolder(kernel, deps);
  } catch (e) {
    deps.warn(
      `[gateway] no console with no window (${e instanceof Error ? e.message : String(e)}); child windows may show`,
    );
    return "failed";
  }
}
