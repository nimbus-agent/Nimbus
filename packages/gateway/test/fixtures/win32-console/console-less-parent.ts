/**
 * Stands in for a background gateway: the test starts this DETACHED, so it has no console, exactly
 * as `nimbus start` starts the gateway. It runs the real `ensureWindowlessConsole()` and writes
 * what it saw to the file named in argv[2].
 *
 * It can never open a window: it launches a child only after it has checked, with its own calls,
 * that it is on a console that has none. Until then every child it starts (the holder) inherits no
 * stream, which is the launch that carries CREATE_NO_WINDOW.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  SANDBOX_CWD_ENV,
  SANDBOX_POLICY_ENV,
} from "../../../src/platform/sandbox/sandbox-policy.ts";
import { buildHelperArgv } from "../../../src/platform/sandbox/win32-argv.ts";
import { ensureWindowlessConsole, openConsoleKernel } from "../../../src/platform/win32-console.ts";

const outFile = process.argv[2] ?? "";
const helper = process.argv[3] ?? "";
const workDir = dirname(outFile);

type SandboxedCount =
  | { up: boolean; consoleCount: number; exit: number | null }
  | { error: string };

const result: Record<string, unknown> = { pid: process.pid };

function exited(child: { once: (e: "exit", f: (code: number | null) => void) => unknown }) {
  return new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
}

const GATEWAY_ENTRY = join(import.meta.dir, "../../../src/index.ts");

/** The text at the top of this process's console: what has been written to it so far. */
function consoleText(): string {
  const k = dlopen("kernel32.dll", {
    CreateFileW: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
      ],
      returns: FFIType.u64,
    },
    ReadConsoleOutputCharacterW: {
      args: [FFIType.u64, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  }).symbols;
  const name = Buffer.from("CONOUT$\0", "utf16le");
  // GENERIC_READ | GENERIC_WRITE, shared for reading and writing, OPEN_EXISTING.
  const handle = k.CreateFileW(ptr(name), 0xc0000000, 3, null, 3, 0, null);
  try {
    const cells = new Uint16Array(16_000);
    const read = new Uint32Array(1);
    // From the top-left cell (a COORD of 0,0), row after row.
    if (k.ReadConsoleOutputCharacterW(handle, ptr(cells), cells.length, 0, ptr(read)) === 0) {
      return "";
    }
    return Buffer.from(cells.buffer, 0, (read[0] ?? 0) * 2).toString("utf16le");
  } finally {
    k.CloseHandle(handle);
  }
}

type WrappedCount =
  | { up: boolean; consoleCount: number; exit: number | null; markerOnConsole: boolean }
  | { error: string };

/**
 * Starts `cmd.exe` in the sandbox through the real sandbox WRAPPER, with the wrapper's stderr this
 * process's console, as a gateway run in a terminal starts a connector. Counts the processes on
 * this console while the child waits: this process, the wrapper and the helper make three, and a
 * child left on the console makes four. Then looks for the line the child wrote to stderr in the
 * console's own text: the wrapper copies it there.
 */
async function wrappedConsoleCount(
  kernel: ReturnType<typeof openConsoleKernel>,
  conout: number,
  id: string,
): Promise<WrappedCount> {
  const policy = { id, permissions: { filesystem: { read: [], write: [] }, network: [] } };
  const cmd = process.env["ComSpec"] ?? String.raw`C:\Windows\System32\cmd.exe`;
  const marker = `nimbus-relayed-${String(process.pid)}`;
  const child = spawn(
    process.execPath,
    [GATEWAY_ENTRY, "__nimbus-sandbox", cmd, "/d", "/c", `echo up& echo ${marker} 1>&2& set /p x=`],
    {
      cwd: workDir,
      env: {
        ...process.env,
        [SANDBOX_POLICY_ENV]: JSON.stringify(policy),
        [SANDBOX_CWD_ENV]: workDir,
        NIMBUS_SANDBOX_HELPER_PATH: helper,
      },
      stdio: ["pipe", "pipe", conout],
      windowsHide: true,
    },
  );
  const done = exited(child);
  const up = await Promise.race([
    new Promise<boolean>((resolve) => child.stdout?.once("data", () => resolve(true))),
    done.then(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 40_000)),
  ]);
  const consoleCount = kernel.consoleProcessCount();
  child.stdin?.end("x\n");
  const exit = await Promise.race([
    done,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000)),
  ]);
  child.kill();
  // Only now: the wrapper writes the last of the child's stderr before it exits.
  return { up, consoleCount, exit, markerOnConsole: consoleText().includes(marker) };
}

/**
 * Starts `cmd.exe` in the sandbox through the real helper DIRECTLY, with the streams given, and
 * counts the processes on this console while the child waits. This process and the helper make
 * two; a child on the same console makes three. (The sandbox wrapper no longer hands the helper a
 * console: see `wrappedConsoleCount`.)
 */
async function sandboxedConsoleCount(
  kernel: ReturnType<typeof openConsoleKernel>,
  stderr: "inherit" | number,
  id: string,
): Promise<SandboxedCount> {
  const policy = { id, permissions: { filesystem: { read: [], write: [] }, network: [] } };
  const cmd = process.env["ComSpec"] ?? String.raw`C:\Windows\System32\cmd.exe`;
  const argv = [
    ...buildHelperArgv(policy, { cwd: workDir }),
    cmd,
    "/d",
    "/c",
    "echo up& set /p x=",
  ];
  const child = spawn(helper, argv, {
    cwd: workDir,
    stdio: ["pipe", "pipe", stderr],
    windowsHide: true,
  });
  const done = exited(child);
  const up = await Promise.race([
    new Promise<boolean>((resolve) => child.stdout?.once("data", () => resolve(true))),
    done.then(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 20_000)),
  ]);
  const consoleCount = kernel.consoleProcessCount();
  // `set /p` leaves errorlevel 1 on an empty line, so give it one character.
  child.stdin?.end("x\n");
  const exit = await Promise.race([
    done,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000)),
  ]);
  child.kill();
  return { up, consoleCount, exit };
}

try {
  const kernel = openConsoleKernel();
  result["before"] = kernel.consoleProcessCount();
  result["outcome"] = await ensureWindowlessConsole();
  const after = { count: kernel.consoleProcessCount(), window: kernel.hasConsoleWindow() };
  result["after"] = after;
  const safe = result["outcome"] === "attached" && after.count > 0 && !after.window;
  if (safe) {
    // The launch that used to get a real console: one stream inherited, `windowsHide` set.
    const probeOut = join(workDir, "probe.json");
    const probe = spawn(process.execPath, [join(import.meta.dir, "console-probe.ts"), probeOut], {
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    });
    result["probeExit"] = await exited(probe);
    result["probe"] = JSON.parse(readFileSync(probeOut, "utf8"));
    result["afterHolder"] = kernel.consoleProcessCount();
  }
  if (safe && helper !== "") {
    const run = (stderr: "inherit" | number, id: string): Promise<SandboxedCount> =>
      sandboxedConsoleCount(kernel, stderr, id).catch((e: unknown) => ({ error: String(e) }));
    // stderr is this process's log file: no stream of the child is a console.
    result["sandboxedPipes"] = await run("inherit", `consoletest-a-${String(process.pid)}`);
    // stderr is this console itself, as when the gateway runs in a terminal.
    // Read and write, as a console stream handed down by a terminal is: `GetConsoleMode`, which
    // the helper tells a console by, needs read access to the handle.
    const conout = openSync("CONOUT$", "r+");
    try {
      result["sandboxedConsoleStderr"] = await run(conout, `consoletest-b-${String(process.pid)}`);
      // The same stream, through the wrapper: the product's path.
      result["wrappedConsoleStderr"] = await wrappedConsoleCount(
        kernel,
        conout,
        `consoletest-c-${String(process.pid)}`,
      ).catch((e: unknown) => ({ error: String(e) }));
    } finally {
      closeSync(conout);
    }
  }
} catch (e) {
  result["error"] = e instanceof Error ? (e.stack ?? e.message) : String(e);
}
writeFileSync(outFile, JSON.stringify(result));
process.exit(0);
