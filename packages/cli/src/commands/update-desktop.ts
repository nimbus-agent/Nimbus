import { type CliBasePaths, getCliBasePaths } from "../paths.ts";
import { currentLaunchInput, launchPlan, startApp } from "../update/desktop-launch.ts";
import {
  type DesktopUpdateDeps,
  EXIT_FAILED,
  runDesktopCheck,
  runDesktopUpdate,
} from "../update/desktop-update.ts";
import { RELEASE_BASE } from "../update/release-download.ts";
import { NIMBUS_VERSION } from "../version.ts";
import type { UpdateArgs } from "./update.ts";

const CLEAR_LINE = "\r\u001b[2K";

/** Lines to stdout, and one line that is redrawn while the app works (at a terminal only). */
export function terminalOutput(out: { write(text: string): unknown }, isTty: boolean) {
  let drawn = false;
  const clear = (): void => {
    if (drawn) out.write(CLEAR_LINE);
    drawn = false;
  };
  return {
    log: (line: string): void => {
      clear();
      out.write(`${line}\n`);
    },
    status: (line: string): void => {
      if (!isTty) return;
      clear();
      out.write(line);
      drawn = true;
    },
  };
}

/** `nimbus update` and `nimbus update --check` in a desktop install. Resolves to the exit code. */
export async function runDesktopUpdateCommand(
  args: UpdateArgs,
  readLine: () => Promise<string>,
  overrides: Partial<DesktopUpdateDeps> = {},
  paths: () => CliBasePaths = getCliBasePaths,
): Promise<number> {
  // First: it also refuses a bad NIMBUS_DEMO value. The demo never touches the real install (I41).
  const base = paths();
  if (base.demo === true) {
    console.error("nimbus update: not available in demo mode; run it without --demo.");
    return EXIT_FAILED;
  }
  const { log, status } = terminalOutput(process.stdout, process.stdout.isTTY === true);
  let interrupted = false;
  const onInterrupt = (): void => {
    interrupted = true;
  };
  const deps: DesktopUpdateDeps = {
    platform: process.platform,
    currentVersion: NIMBUS_VERSION,
    source: { base: RELEASE_BASE, fetch: (url, init) => fetch(url, init) },
    dir: base.runtimeDir,
    plan: () => launchPlan(currentLaunchInput()),
    start: (plan) => {
      // Only from here on: at the question Ctrl+C simply ends the command.
      process.on("SIGINT", onInterrupt);
      return startApp(plan);
    },
    confirm: async () => {
      if (args.yes) return true;
      process.stdout.write("Install it now? [y/N] ");
      return /^y(es)?$/i.test((await readLine()).trim());
    },
    log,
    status,
    interrupted: () => interrupted,
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    ...overrides,
  };
  try {
    return args.mode === "check" ? await runDesktopCheck(deps) : await runDesktopUpdate(deps);
  } finally {
    process.off("SIGINT", onInterrupt);
  }
}
