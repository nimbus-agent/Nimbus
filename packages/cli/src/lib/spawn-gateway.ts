import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";

import type { CliPlatformPaths } from "../paths.ts";
import { resolveCliActiveProfileWithSource } from "./active-profile.ts";
import { type GatewayLaunchPlan, resolveGatewayLaunch } from "./resolve-gateway-launch.ts";
import { systemdStartRefusal } from "./sealed-vault.ts";
import {
  handOverSecret,
  needsPassphrase,
  PASSPHRASE_FD,
  PASSPHRASE_FD_ENV,
  PASSPHRASE_NEEDS_TERMINAL,
} from "./vault-unlock.ts";

function gatewayLogBasename(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `gateway-${String(y)}-${m}-${day}.log`;
}

const BUN_INSPECTOR_ENV_KEYS: readonly string[] = [
  "BUN_INSPECT",
  "BUN_INSPECT_BRK",
  "BUN_INSPECT_NOTIFY",
  "BUN_INSPECT_PRELOAD",
  "BUN_INSPECT_CONNECT_TO",
  "BUN_INSPECT_DISABLE",
  "NODE_INSPECT_RESUME_ON_START",
  "NODE_OPTIONS",
];

export function stripInspectorEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of BUN_INSPECTOR_ENV_KEYS) {
    delete out[k];
  }
  return out;
}

export type SpawnGatewayOptions = {
  readonly extraEnv?: Readonly<Record<string, string>>;
  /** What `readUnlockPassphrase` returned. Without it a passphrase vault refuses here. */
  readonly passphrase?: string | undefined;
};

type SpawnedGateway = { pid: number; logPath: string; logStartOffset: number };

/**
 * The outside world `spawnGateway` reaches, injectable for its tests alone — production callers
 * pass nothing and get the real launch resolver and `node:child_process`'s `spawn`. A real
 * spawn cannot show a test the env, stdio and flags the child was given, and cannot be made to report
 * no pid on demand.
 */
export type SpawnGatewayDeps = {
  readonly resolveLaunch: () => GatewayLaunchPlan;
  readonly spawn: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => Pick<ChildProcess, "pid" | "unref"> & Partial<Pick<ChildProcess, "stdio" | "once">>;
};

const DEFAULT_SPAWN_GATEWAY_DEPS: SpawnGatewayDeps = {
  resolveLaunch: () => resolveGatewayLaunch(process.execPath, import.meta.url),
  spawn,
};

/**
 * Launches the gateway detached, its stdout/stderr appended to today's log. All of the work but
 * handing a passphrase over is synchronous, so the spawn happens at call time, and a launch failure
 * REJECTS rather than throwing at the caller.
 */
export function spawnGateway(
  paths: CliPlatformPaths,
  opts: SpawnGatewayOptions = {},
  deps: SpawnGatewayDeps = DEFAULT_SPAWN_GATEWAY_DEPS,
): Promise<SpawnedGateway> {
  return Promise.try(() => launchGateway(paths, opts, deps));
}

function gatewayChildEnv(
  profile: ReturnType<typeof resolveCliActiveProfileWithSource>,
  logPath: string,
  extraEnv: SpawnGatewayOptions["extraEnv"],
  sendsPassphrase: boolean,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = stripInspectorEnv(process.env);
  env["NIMBUS_GATEWAY_LOG_PATH"] = logPath;
  // Only a profile chosen by NIMBUS_PROFILE travels in the env. A marker/default profile must
  // NOT: the gateway would then record source "env", and doctor / `config explain` could never
  // say that a later `nimbus profile switch` needs a restart. It reads the marker itself.
  if (profile.source === "env") {
    env["NIMBUS_PROFILE"] = profile.name;
  } else {
    delete env["NIMBUS_PROFILE"];
  }
  Object.assign(env, extraEnv);
  delete env[PASSPHRASE_FD_ENV];
  if (sendsPassphrase) env[PASSPHRASE_FD_ENV] = String(PASSPHRASE_FD);
  return env;
}

async function launchGateway(
  paths: CliPlatformPaths,
  opts: SpawnGatewayOptions,
  deps: SpawnGatewayDeps,
): Promise<SpawnedGateway> {
  const launch = deps.resolveLaunch();
  if (!launch.ok) {
    throw new Error(launch.message);
  }

  // A demo gateway keeps its credentials in memory, whatever `[vault]` says (I41).
  const refusal = paths.demo === true ? null : systemdStartRefusal(paths.configDir);
  if (refusal !== null) {
    throw new Error(refusal);
  }
  // Checked here too, so a caller that forgot to ask starts nothing rather than a gateway that dies.
  const passphrase = needsPassphrase(paths) ? opts.passphrase : undefined;
  if (needsPassphrase(paths) && passphrase === undefined) {
    throw new Error(PASSPHRASE_NEEDS_TERMINAL);
  }

  // The gateway's own order (NIMBUS_PROFILE, then the marker), validated here so a bad name is
  // refused with its source before anything is spawned.
  const profile = resolveCliActiveProfileWithSource(paths.configDir);

  const logPath = join(paths.logDir, gatewayLogBasename());
  const executable = launch.cmd[0];
  if (executable === undefined || executable === "") {
    throw new Error("Gateway launch command is empty");
  }
  const spawnArgs = launch.cmd.slice(1);
  const logFd = openSync(logPath, "a");
  const logStartOffset = fstatSync(logFd).size;
  let pid: number;
  let child: ReturnType<SpawnGatewayDeps["spawn"]>;
  try {
    writeSync(
      logFd,
      `\n--- ${new Date().toISOString()} nimbus: spawning gateway (${launch.cmd.join(" ")}) ---\n`,
    );
    const spawnOpts: SpawnOptions = {
      cwd: launch.cwd,
      stdio: ["ignore", logFd, logFd, ...(passphrase === undefined ? [] : ["pipe" as const])],
      windowsHide: true,
      env: gatewayChildEnv(profile, logPath, opts.extraEnv, passphrase !== undefined),
      // Its own session: otherwise a terminal that closes right after the command, as with
      // `ssh -t host nimbus start`, takes the gateway along.
      detached: true,
    };
    child = deps.spawn(executable, spawnArgs, spawnOpts);
    const p = child.pid;
    if (p === undefined) {
      throw new Error("Gateway spawn did not return a process id");
    }
    pid = p;
  } finally {
    closeSync(logFd);
  }
  if (passphrase !== undefined) await handOverSecret(child, passphrase);
  child.unref();

  return { pid, logPath, logStartOffset };
}
