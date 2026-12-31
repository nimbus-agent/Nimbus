import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { needsPassphrase, PASSPHRASE_FD_ENV } from "../lib/vault-unlock.ts";
import { type CliBasePaths, getCliBasePaths, requireProfilePaths } from "../paths.ts";
import { type ManagedInstall, managedInstall } from "../update/managed-install.ts";
import {
  type ManagerUpdateDeps,
  runManagerCheck,
  runManagerUpdate,
} from "../update/manager-update.ts";
import { RELEASE_BASE } from "../update/release-download.ts";
import { runInherited } from "../update/script-update.ts";
import { NIMBUS_VERSION } from "../version.ts";
import type { UpdateArgs } from "./update.ts";
import { gatewayControl, productionWiring } from "./update-script.ts";

const SCOOP_BY_HAND =
  "Run these in turn: nimbus stop, scoop update, scoop update nimbus, nimbus start.";

/** The Homebrew or Scoop copy this CLI is, or undefined; also when self-update is switched off. */
export function currentManagedInstall(
  env: Readonly<Record<string, string | undefined>> = process.env,
  find: typeof managedInstall = managedInstall,
): ManagedInstall | undefined {
  if (env["NIMBUS_UPDATER_DISABLE"] === "1") return undefined;
  let execPath = process.execPath;
  try {
    execPath = realpathSync(execPath);
  } catch {
    // Keep the path as given.
  }
  return find(process.platform, execPath);
}

/** Why Scoop cannot take over: after this command ends nobody can type, and nothing shows output. */
export function scoopHandoverRefusal(terminal: boolean, passphrase: boolean): string | null {
  if (!terminal) return `Updating through Scoop from here needs a terminal. ${SCOOP_BY_HAND}`;
  if (passphrase) {
    return `The vault asks for a passphrase when the gateway starts, and Scoop can only update after this command has ended. ${SCOOP_BY_HAND}`;
  }
  return null;
}

/** The version a CLI prints; its other output is ignored. */
export async function versionOf(cli: string): Promise<string | undefined> {
  const res = spawnSync(cli, ["--version"], {
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  if (res.status !== 0) return undefined;
  return /\d+\.\d+\.\d+\S*/.exec(res.stdout)?.[0];
}

/** `nimbus update` for a Homebrew or Scoop copy. Resolves to the exit code. */
export async function runManagerUpdateCommand(
  install: ManagedInstall,
  args: UpdateArgs,
  readLine: () => Promise<string>,
  overrides: Partial<ManagerUpdateDeps> = {},
  paths: () => CliBasePaths = getCliBasePaths,
): Promise<number> {
  // First: it also refuses a bad NIMBUS_DEMO value. The demo never touches the real install (I41).
  if (paths().demo === true) {
    console.error("nimbus update: not available in demo mode; run it without --demo.");
    return 1;
  }
  const env = { ...process.env };
  delete env[PASSPHRASE_FD_ENV];
  const deps: ManagerUpdateDeps = {
    install,
    currentVersion: NIMBUS_VERSION,
    source: { base: RELEASE_BASE, fetch: (url, init) => fetch(url, init) },
    gateway: gatewayControl(productionWiring()),
    run: runInherited,
    versionOf,
    handoverRefusal: () =>
      scoopHandoverRefusal(
        process.stdin.isTTY === true && process.stdout.isTTY === true,
        needsPassphrase(requireProfilePaths()),
      ),
    confirm: async (question) => {
      if (args.yes) return true;
      process.stdout.write(question);
      return /^y(es)?$/i.test((await readLine()).trim());
    },
    log: (line) => console.log(line),
    env,
    pid: process.pid,
    ...overrides,
  };
  try {
    return args.mode === "check" ? await runManagerCheck(deps) : await runManagerUpdate(deps);
  } catch (err) {
    console.error(`nimbus update: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
