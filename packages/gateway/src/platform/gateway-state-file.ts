import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { processEnvGet } from "./env-access.ts";
import type { PlatformPaths } from "./paths.ts";

export function gatewayStateFilePath(paths: PlatformPaths): string {
  return join(paths.runtimeDir, "gateway.json");
}

export type WriteGatewayStateOptions = {
  pid: number;
  socketPath: string;
  logPath?: string;
};

export function writeGatewayStateFile(paths: PlatformPaths, opts: WriteGatewayStateOptions): void {
  const envLog = processEnvGet("NIMBUS_GATEWAY_LOG_PATH");
  const logPath = opts.logPath ?? (envLog !== undefined && envLog !== "" ? envLog : undefined);
  const state: {
    pid: number;
    socketPath: string;
    profile: string;
    dataDir: string;
    logPath?: string;
  } = {
    pid: opts.pid,
    socketPath: opts.socketPath,
    profile: paths.profile.name,
    dataDir: paths.dataDir,
  };
  if (logPath !== undefined) {
    state.logPath = logPath;
  }
  writeFileSync(gatewayStateFilePath(paths), `${JSON.stringify(state, undefined, 2)}\n`, "utf8");
}

/** The pid a state file names, or `undefined` when it is absent or not a state file. */
function statePidOf(path: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    const pid =
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "pid") : undefined;
    return typeof pid === "number" ? pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Removes the state file only when it names `ownerPid`. Another launcher's gateway can bind the
 * socket first and write its own state; a gateway that lost that race, then stopped, must leave
 * the winner's file, or every CLI command reports "not running" while it serves.
 */
export function removeGatewayStateFile(paths: PlatformPaths, ownerPid: number): void {
  const path = gatewayStateFilePath(paths);
  if (statePidOf(path) !== ownerPid) return;
  try {
    unlinkSync(path);
  } catch {
    /* ignore — already gone */
  }
}
