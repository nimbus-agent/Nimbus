/**
 * Stands in for a background gateway: the test starts this DETACHED, so it has no console, exactly
 * as `nimbus start` starts the gateway. It runs the real `ensureWindowlessConsole()` and writes
 * what it saw to the file named in argv[2].
 *
 * It can never open a window: it launches a child only after it has checked, with its own calls,
 * that it is on a console that has none. Until then every child it starts (the holder) inherits no
 * stream, which is the launch that carries CREATE_NO_WINDOW.
 */
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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

/**
 * Starts `cmd.exe` in the sandbox through the real helper, sharing this process's console the way
 * the sandbox wrapper does, and counts the processes on this console while the child waits.
 * This process and the helper make two; a child on the same console makes three.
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
    } finally {
      closeSync(conout);
    }
  }
} catch (e) {
  result["error"] = e instanceof Error ? (e.stack ?? e.message) : String(e);
}
writeFileSync(outFile, JSON.stringify(result));
process.exit(0);
