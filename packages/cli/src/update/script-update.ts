import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

import { PASSPHRASE_FD_ENV } from "../lib/vault-unlock.ts";
import { type InstallShape, installedCliPath, scriptInstallDir } from "./install-shape.ts";
import {
  compareVersions,
  downloadReleaseFile,
  type ReleaseSource,
  resolveLatestTag,
} from "./release-download.ts";
import {
  checksumFor,
  sha256Hex,
  UPDATER_PUBLIC_KEY_BASE64,
  verifySha256sumsSignature,
} from "./release-signature.ts";

/**
 * Phase 9 slice 7b (owner ruling 2026-12-11): a script-installed CLI updates by running the
 * release's own install script. The script is trusted only through the release's SHA256SUMS, and
 * SHA256SUMS only through its Ed25519 signature for this tag (release-signature.ts); the script is
 * then handed that same verified file (`--checksums-file` / `-ChecksumsFile`) to check the archive
 * against. The gateway is stopped first and started again afterwards, with the NEW binary.
 */

export interface GatewayControl {
  /** The running gateway's pid, or undefined (a stale state file counts as not running). */
  runningPid(): Promise<number | undefined>;
  /** False when the gateway refused, because an approved infrastructure change runs. */
  stop(): Promise<boolean>;
  isAlive(pid: number): boolean;
  /** Why this process could not start the gateway again after stopping it, or null. */
  restartRefusal?(): Promise<string | null>;
}

/** Runs a program with inherited stdio and resolves with its exit code. */
export type RunProgram = (
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
) => Promise<number>;

export interface ScriptUpdateDeps {
  readonly shape: InstallShape;
  readonly currentVersion: string;
  readonly source: ReleaseSource;
  readonly publicKey?: string;
  readonly gateway: GatewayControl;
  readonly run: RunProgram;
  /** Asked once, after the versions are shown; `--yes` passes `async () => true`. */
  readonly confirm: () => Promise<boolean>;
  readonly log: (line: string) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly stopWaitMs?: number;
  /** Tests only: extra environment for the install script (e.g. NIMBUS_INSTALL_BASE_URL). */
  readonly scriptEnv?: Readonly<Record<string, string>>;
}

export const runInherited: RunProgram = (command, args, env) =>
  new Promise((resolveExit, reject) => {
    const child = spawn(command, [...args], { stdio: "inherit", env: { ...env } });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolveExit(code ?? (signal === null ? 1 : 128)));
  });

/**
 * Windows environment names are case-insensitive, but a spread of process.env is a plain object:
 * `SYSTEMROOT` (as MSYS shells spell it) must still be found, and a `PSMODULEPATH` left beside the
 * pinned `PSModulePath` would sort first in the environment block and win.
 */
function envLookup(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) if (k.toLowerCase() === lower && v) return v;
  return undefined;
}

function withoutKeys(
  env: Readonly<Record<string, string | undefined>>,
  names: readonly string[],
): Record<string, string | undefined> {
  const drop = new Set(names.map((n) => n.toLowerCase()));
  return Object.fromEntries(Object.entries(env).filter(([k]) => !drop.has(k.toLowerCase())));
}

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Windows PowerShell 5.1 by its full path, and the environment to run it with: a pwsh terminal's
 * PSModulePath shadows 5.1's own modules.
 */
export function windowsPowerShell(env: Readonly<Record<string, string | undefined>>): {
  command: string;
  env: Record<string, string | undefined>;
} {
  const systemRoot =
    envLookup(env, "SystemRoot") ?? envLookup(env, "windir") ?? String.raw`C:\Windows`;
  const psHome = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0");
  return {
    command: win32.join(psHome, "powershell.exe"),
    env: {
      ...withoutKeys(env, ["PSModulePath", "NIMBUS_INSTALL_PARENT_PID", PASSPHRASE_FD_ENV]),
      PSModulePath: win32.join(psHome, "Modules"),
    },
  };
}

/** The command line that runs the downloaded script. */
export function scriptCommand(
  shape: InstallShape,
  scriptPath: string,
  version: string,
  sumsPath: string,
  env: Readonly<Record<string, string | undefined>>,
): { command: string; args: string[]; env: Record<string, string | undefined> } {
  if (shape.platform === "win32") {
    const ps = windowsPowerShell(env);
    return {
      command: ps.command,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
        "-FromRelease",
        version,
        "-Yes",
        "-ChecksumsFile",
        sumsPath,
      ],
      env: { ...ps.env, NIMBUS_INSTALL_PARENT_PID: String(process.pid) },
    };
  }
  return {
    command: "/bin/sh",
    args: [scriptPath, "--from-release", version, "--yes", "--checksums-file", sumsPath],
    env: withoutKeys(env, [PASSPHRASE_FD_ENV]),
  };
}

async function downloadAndVerifyScript(
  deps: ScriptUpdateDeps,
  tag: string,
  scriptName: string,
  work: string,
): Promise<{ readonly sumsPath: string; readonly scriptPath: string } | undefined> {
  const { log } = deps;
  const sums = await downloadReleaseFile(deps.source, tag, "SHA256SUMS");
  let sig: Uint8Array;
  try {
    sig = await downloadReleaseFile(deps.source, tag, "SHA256SUMS.sig");
  } catch {
    log(`${tag} has no SHA256SUMS.sig, so its install script cannot be verified here.`);
    log(`Update by re-running ${scriptName} from the release page.`);
    return undefined;
  }
  const sigText = new TextDecoder().decode(sig);
  if (!verifySha256sumsSignature(tag, sums, sigText, deps.publicKey ?? UPDATER_PUBLIC_KEY_BASE64)) {
    log(`The signature on ${tag}'s SHA256SUMS does not verify. Nothing was run.`);
    return undefined;
  }
  const script = await downloadReleaseFile(deps.source, tag, scriptName);
  const expected = checksumFor(new TextDecoder().decode(sums), scriptName);
  if (sha256Hex(script) !== expected) {
    log(`${scriptName} does not match ${tag}'s signed SHA256SUMS. Nothing was run.`);
    return undefined;
  }
  const sumsPath = join(work, "SHA256SUMS");
  const scriptPath = join(work, scriptName);
  writeFileSync(sumsPath, sums);
  writeFileSync(scriptPath, script);
  log(`Verified ${scriptName} for ${tag} (Ed25519-signed SHA256SUMS).`);
  return { sumsPath, scriptPath };
}

/** What stopping the gateway before an update needs. */
export interface StopForUpdateDeps {
  readonly gateway: GatewayControl;
  readonly log: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly stopWaitMs?: number;
}

export async function stopGatewayForUpdate(
  deps: StopForUpdateDeps,
): Promise<{ readonly stopped: boolean; readonly pid: number | undefined }> {
  const pid = await deps.gateway.runningPid();
  if (pid === undefined) return { stopped: true, pid: undefined };
  const refusal = (await deps.gateway.restartRefusal?.()) ?? null;
  if (refusal !== null) {
    // Said before the stop: an update that could not start the gateway again would leave it down.
    deps.log(`${refusal} Nothing was installed.`);
    return { stopped: false, pid };
  }
  deps.log("Stopping the gateway…");
  if (!(await deps.gateway.stop())) {
    deps.log("Nothing was installed.");
    return { stopped: false, pid };
  }
  const sleep = deps.sleep ?? sleepMs;
  const deadline = Date.now() + (deps.stopWaitMs ?? 20_000);
  while (deps.gateway.isAlive(pid) && Date.now() < deadline) await sleep(250);
  if (deps.gateway.isAlive(pid)) {
    deps.log(`The gateway (pid ${pid}) did not stop; nothing was installed.`);
    return { stopped: false, pid };
  }
  return { stopped: true, pid };
}

/** Resolves with the exit code `nimbus update` should end with. */
export async function runScriptUpdate(deps: ScriptUpdateDeps): Promise<number> {
  const env = deps.env ?? process.env;
  const log = deps.log;
  if (env["NIMBUS_UPDATER_DISABLE"] === "1") {
    log("Self-update is off (NIMBUS_UPDATER_DISABLE=1).");
    return 1;
  }
  const installDir = scriptInstallDir(deps.shape);
  const cli = installedCliPath(deps.shape);
  if (installDir === undefined || cli === undefined) {
    log("Cannot name the install directory; update by re-running the install script.");
    return 1;
  }

  const tag = await resolveLatestTag(deps.source);
  const latest = tag.slice(1);
  log(`current: ${deps.currentVersion}`);
  log(`latest:  ${latest}`);
  if (compareVersions(latest, deps.currentVersion) <= 0) {
    log("Nimbus is up to date.");
    return 0;
  }
  if (!(await deps.confirm())) {
    log("Aborted.");
    return 0;
  }

  const scriptName = deps.shape.platform === "win32" ? "install.ps1" : "install.sh";
  const work = mkdtempSync(join(tmpdir(), "nimbus-update-"));
  try {
    chmodSync(work, 0o700);
    const verified = await downloadAndVerifyScript(deps, tag, scriptName, work);
    if (verified === undefined) return 1;

    const gw = await stopGatewayForUpdate(deps);
    if (!gw.stopped) return 1;

    const cmd = scriptCommand(deps.shape, verified.scriptPath, latest, verified.sumsPath, {
      ...env,
      ...deps.scriptEnv,
    });
    const code = await deps.run(cmd.command, cmd.args, cmd.env);
    if (code !== 0) {
      log(`${scriptName} exited with ${code}.`);
      return code;
    }
    const pid = gw.pid;
    if (pid !== undefined) {
      const started = await deps.run(cli, ["start", "--no-wizard"], { ...env });
      if (started !== 0) {
        log(
          `Updated to ${latest}, but the gateway did not start again (exit ${started}). Run \`nimbus start\`.`,
        );
        return started;
      }
    }
    log(`Updated to ${latest}.`);
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
