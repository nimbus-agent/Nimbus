/**
 * A sandboxed child on Windows is never handed a console.
 *
 * A process on a console can send Ctrl+C or Ctrl+Break to every other process on it
 * (`GenerateConsoleCtrlEvent`), and can read and write it. The sandbox helper gives its child a
 * console of its own, except when one of the three streams it was handed IS a console: a handle of
 * one console cannot be used from a process on another, so there it leaves the child where it is.
 * A gateway run in a terminal hands its stderr down, so that exception was the usual case: the
 * child sat on the user's terminal, and its Ctrl+C was measured to end the launcher.
 *
 * Two parts close it. The sandbox wrapper, whose own streams can be a console, gives the helper a
 * pipe in place of each one and copies it across ({@link isolatingStdio}, {@link relayChildOutput}).
 * And the Windows runner, which every launch of a sandboxed child goes through, refuses a launch
 * that would hand a console down ({@link consoleStreamsHandedDown}), so a caller added later cannot
 * reopen it.
 */

import type { StdioOptions } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { isatty } from "node:tty";

/** Whether the file descriptor is a console. */
export type IsConsole = (fd: number) => boolean;

/** The real check. A descriptor that is closed or unknown is not a console. */
export const isConsoleFd: IsConsole = (fd) => {
  try {
    return isatty(fd);
  } catch {
    return false;
  }
};

type Slot = "inherit" | "ignore" | "pipe";

/** The three stdio entries of a launch that hands no console down. */
export type IsolatingStdio = [stdin: Slot, stdout: Slot, stderr: Slot];

const STREAM_NAMES = ["stdin", "stdout", "stderr"] as const;

/**
 * The stdio for a launch that passes this process's streams on, with each console among them
 * replaced. Off Windows nothing is replaced.
 *
 * - stdin a console: the child reads end-of-file. No product launch gives a sandboxed child a
 *   console to read (each one passes a pipe); this keeps a child from reading what is typed in the
 *   terminal when the wrapper is run by hand.
 * - stdout or stderr a console: a pipe, which the caller copies to its own stream.
 */
export function isolatingStdio(
  platform: NodeJS.Platform,
  isConsole: IsConsole = isConsoleFd,
): IsolatingStdio {
  if (platform !== "win32") return ["inherit", "inherit", "inherit"];
  return [
    isConsole(0) ? "ignore" : "inherit",
    isConsole(1) ? "pipe" : "inherit",
    isConsole(2) ? "pipe" : "inherit",
  ];
}

/** The descriptor a stdio entry passes on as it is, or null when it passes none (a pipe, nothing). */
function passedOnFd(entry: unknown, slot: number): number | null {
  if (entry === "inherit") return slot;
  if (typeof entry === "number") return entry;
  if (typeof entry === "object" && entry !== null) {
    const fd = (entry as { fd?: unknown }).fd;
    if (typeof fd === "number") return fd;
  }
  return null;
}

/**
 * The names of the child's streams (`stdin`, `stdout`, `stderr`) that `stdio` would connect to a
 * console. Empty for a launch that is safe. `stdio` is read as `child_process.spawn` reads it: no
 * value means three pipes, a string applies to all three.
 */
export function consoleStreamsHandedDown(
  stdio: StdioOptions | undefined,
  isConsole: IsConsole = isConsoleFd,
): string[] {
  if (stdio === undefined) return [];
  const entries: readonly unknown[] = typeof stdio === "string" ? [stdio, stdio, stdio] : stdio;
  const found: string[] = [];
  STREAM_NAMES.forEach((name, slot) => {
    const fd = passedOnFd(entries[slot], slot);
    if (fd !== null && isConsole(fd)) found.push(name);
  });
  return found;
}

/** What {@link relayChildOutput} copies from, and to. */
export type RelayedChild = { readonly stdout?: Readable | null; readonly stderr?: Readable | null };
export type RelaySinks = { readonly stdout: Writable; readonly stderr: Writable };

/**
 * Copies one stream to its sink, and resolves once the stream has ended and the sink has taken the
 * last of it. Never rejects: a stream or a sink that fails ends the copy, and the child's exit code
 * is still the wrapper's.
 */
function relayOne(source: Readable, sink: Writable): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    // Without a listener an `error` on either side is thrown, and would end the wrapper in place
    // of the child's own exit code.
    sink.on("error", () => {
      // The terminal is gone, the child is not: keep reading, or it blocks once the pipe is full.
      source.unpipe(sink);
      source.resume();
      settle();
    });
    source.on("error", settle);
    source.on("end", () => {
      // The sink failed earlier: there is nothing left to wait for.
      if (settled) return;
      // An empty write is called back after every write queued before it: the sink has the lot.
      try {
        sink.write("", settle);
      } catch {
        settle();
      }
    });
    // `end: false`: the sink is this process's own stream, which outlives the child.
    source.pipe(sink, { end: false });
  });
}

/**
 * Copies each stream the child was given as a pipe to this process's own. Returns null when the
 * child has no piped stream (nothing was replaced), else a promise that resolves when every copied
 * stream has ended and been written out.
 */
export function relayChildOutput(child: RelayedChild, sinks: RelaySinks): Promise<void> | null {
  const copies: Promise<void>[] = [];
  if (child.stdout != null) copies.push(relayOne(child.stdout, sinks.stdout));
  if (child.stderr != null) copies.push(relayOne(child.stderr, sinks.stderr));
  if (copies.length === 0) return null;
  return Promise.all(copies).then(() => undefined);
}
