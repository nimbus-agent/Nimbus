import { spawn } from "node:child_process";

import { resolveGatewayLaunch } from "./resolve-gateway-launch.ts";

export type DbCompactSpawnDeps = {
  readonly resolveLaunch: () => ReturnType<typeof resolveGatewayLaunch>;
  readonly spawn: typeof spawn;
};

export const DB_COMPACT_SPAWN: DbCompactSpawnDeps = {
  resolveLaunch: () => resolveGatewayLaunch(process.execPath, import.meta.url),
  spawn,
};

/** Has the gateway's executable compact the database and say how it went; resolves with its exit code. */
export async function runDbCompact(deps: DbCompactSpawnDeps): Promise<number> {
  const launch = deps.resolveLaunch();
  if (!launch.ok) throw new Error(launch.message);
  const child = deps.spawn(String(launch.cmd[0]), [...launch.cmd.slice(1), "__nimbus-db-compact"], {
    cwd: launch.cwd,
    stdio: "inherit",
    windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
}
