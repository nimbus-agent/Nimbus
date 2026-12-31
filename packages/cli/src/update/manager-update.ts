import type { ManagedInstall } from "./managed-install.ts";
import { compareVersions, type ReleaseSource, resolveLatestTag } from "./release-download.ts";
import { scoopHandover } from "./scoop-handover.ts";
import { type GatewayControl, type RunProgram, stopGatewayForUpdate } from "./script-update.ts";

/**
 * `nimbus update` for a Homebrew or Scoop copy (owner, 2026-12-31): these two need no administrator
 * password, so it runs their own command after a yes. The files stay the manager's; nothing is
 * downloaded or replaced here. The gateway is stopped first and started again afterwards, whatever
 * the manager answered.
 */
export interface ManagerUpdateDeps {
  readonly install: ManagedInstall;
  readonly currentVersion: string;
  readonly source: ReleaseSource;
  readonly gateway: GatewayControl;
  readonly run: RunProgram;
  /** What the CLI at this path calls itself; undefined when it does not run. */
  readonly versionOf: (cli: string) => Promise<string | undefined>;
  /** Why the hand-over to Scoop cannot work from here, or null. */
  readonly handoverRefusal: () => string | null;
  readonly confirm: (question: string) => Promise<boolean>;
  readonly log: (line: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly pid: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly stopWaitMs?: number;
}

const COMMAND = { homebrew: "brew upgrade nimbus", scoop: "scoop update nimbus" } as const;

/** Shows both versions. `undefined` when the newest one cannot be read. */
async function newerExists(deps: ManagerUpdateDeps): Promise<boolean | undefined> {
  let latest: string;
  try {
    latest = (await resolveLatestTag(deps.source)).slice(1);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    deps.log(`Could not read the newest version: ${why}`);
    return undefined;
  }
  deps.log(`current: ${deps.currentVersion}`);
  deps.log(`latest:  ${latest}`);
  return compareVersions(latest, deps.currentVersion) > 0;
}

/** `--check`: 1 when a newer release exists, 0 when not, 2 when it cannot tell. */
export async function runManagerCheck(deps: ManagerUpdateDeps): Promise<number> {
  const newer = await newerExists(deps);
  if (newer === undefined) return 2;
  return newer ? 1 : 0;
}

export async function runManagerUpdate(deps: ManagerUpdateDeps): Promise<number> {
  const newer = await newerExists(deps);
  if (newer === undefined) return 1;
  if (!newer) {
    deps.log("Nimbus is up to date.");
    return 0;
  }
  const { manager } = deps.install;
  const refusal = manager === "scoop" ? deps.handoverRefusal() : null;
  if (refusal !== null) {
    deps.log(refusal);
    return 1;
  }
  if (!(await deps.confirm(`Run \`${COMMAND[manager]}\` now? [y/N] `))) {
    deps.log(`Nothing was changed. To update later: ${COMMAND[manager]}`);
    return 0;
  }
  return manager === "homebrew" ? updateWithHomebrew(deps) : handToScoop(deps);
}

/** Starts the gateway again with the manager's current copy. */
async function startAgain(deps: ManagerUpdateDeps): Promise<number> {
  const code = await deps.run(deps.install.cli, ["start", "--no-wizard"], deps.env);
  if (code !== 0) {
    deps.log(`The gateway did not start again (exit ${code}). Run \`nimbus start\`.`);
  }
  return code;
}

async function updateWithHomebrew(deps: ManagerUpdateDeps): Promise<number> {
  const brew = deps.install.program;
  // By itself Homebrew looks for new versions once a day. Done while the gateway still runs.
  if ((await deps.run(brew, ["update"], deps.env)) !== 0) {
    deps.log("Homebrew could not refresh its package list; going on with the one it has.");
  }
  const gateway = await stopGatewayForUpdate(deps);
  if (!gateway.stopped) return 1;
  let brewCode: number;
  let started = 0;
  try {
    brewCode = await deps.run(brew, ["upgrade", "nimbus"], {
      ...deps.env,
      HOMEBREW_NO_AUTO_UPDATE: "1",
    });
  } finally {
    if (gateway.pid !== undefined) started = await startAgain(deps);
  }
  if (brewCode !== 0) {
    deps.log(`Homebrew exited with ${brewCode}.`);
    return brewCode;
  }
  const now = await deps.versionOf(deps.install.cli);
  if (now === undefined) {
    deps.log("The updated nimbus does not run. Try: brew reinstall nimbus");
    return 1;
  }
  if (now === deps.currentVersion) {
    deps.log(`Homebrew does not have the new version yet; this is still ${now}.`);
    return 1;
  }
  deps.log(`Updated to ${now}.`);
  return started;
}

async function handToScoop(deps: ManagerUpdateDeps): Promise<number> {
  const gateway = await stopGatewayForUpdate(deps);
  if (!gateway.stopped) return 1;
  const restart = gateway.pid !== undefined;
  const cmd = scoopHandover(deps.install, deps.currentVersion, restart, deps.pid, deps.env);
  let code: number;
  try {
    code = await deps.run(cmd.command, cmd.args, cmd.env);
  } catch {
    code = 1;
  }
  if (code !== 0) {
    deps.log("Windows PowerShell could not be started, so nothing was updated.");
    if (restart) await startAgain(deps);
    return 1;
  }
  deps.log(
    "Scoop updates Nimbus as soon as this command ends; its output follows below the prompt.",
  );
  return 0;
}
