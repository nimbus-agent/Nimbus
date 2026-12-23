import { spawn } from "node:child_process";

import { resolveGatewayLaunch } from "./resolve-gateway-launch.ts";
import { handOverSecret, PASSPHRASE_FD, PASSPHRASE_FD_ENV } from "./vault-unlock.ts";

/** Runs one operation of the gateway executable's vault setup role; resolves with its exit code. */
export type VaultSetupRun = (args: readonly string[], secret?: string) => Promise<number>;

export type VaultSetupSpawnDeps = {
  readonly resolveLaunch: () => ReturnType<typeof resolveGatewayLaunch>;
  readonly spawn: typeof spawn;
};

const DEFAULT_DEPS: VaultSetupSpawnDeps = {
  resolveLaunch: () => resolveGatewayLaunch(process.execPath, import.meta.url),
  spawn,
};

/** The gateway is the only Vault writer, so the CLI has its executable do the work. */
export async function runVaultSetup(
  args: readonly string[],
  secret?: string,
  deps: VaultSetupSpawnDeps = DEFAULT_DEPS,
): Promise<number> {
  const launch = deps.resolveLaunch();
  if (!launch.ok) throw new Error(launch.message);
  const [command = "", ...prefix] = launch.cmd;
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[PASSPHRASE_FD_ENV];
  if (secret !== undefined) env[PASSPHRASE_FD_ENV] = String(PASSPHRASE_FD);
  const child = deps.spawn(command, [...prefix, "__nimbus-vault-setup", ...args], {
    cwd: launch.cwd,
    env,
    stdio: ["inherit", "inherit", "inherit", ...(secret === undefined ? [] : ["pipe" as const])],
    windowsHide: true,
  });
  const exit = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
  // Both at once: a role that fails before it reads must still report its own exit, and one that
  // never started its own error, not that nothing could be handed to it.
  const [ended, sent] = await Promise.allSettled([
    exit,
    secret === undefined ? undefined : handOverSecret(child, secret),
  ]);
  if (ended.status === "rejected") throw ended.reason;
  if (sent.status === "rejected") throw sent.reason;
  return ended.value;
}
