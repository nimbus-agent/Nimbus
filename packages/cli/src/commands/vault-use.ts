import { resolve } from "node:path";

import { resolveGatewayLaunch } from "../lib/resolve-gateway-launch.ts";

const USAGE = `Usage: nimbus vault use sealed-file --key-file <path> [--systemd-credential] [--start-empty]

Keeps credentials in one encrypted file instead of the system keyring (Linux only).
  --key-file <path>       The machine's key: 32 random bytes in base64, readable by you alone.
                          Make one with: (umask 077; head -c 32 /dev/urandom | base64 > <path>)
  --systemd-credential    Read the key from systemd (credential nimbus-vault-key) at every start.
  --start-empty           Go on although the system keyring may hold credentials.`;

export type VaultUseDeps = {
  readonly resolveLaunch: () => ReturnType<typeof resolveGatewayLaunch>;
  /** Runs the gateway executable on this terminal and returns its exit code. */
  readonly run: (cmd: readonly string[], cwd: string | undefined) => number;
};

export const DEFAULT_DEPS: VaultUseDeps = {
  resolveLaunch: () => resolveGatewayLaunch(process.execPath, import.meta.url),
  run: (cmd, cwd) =>
    Bun.spawnSync({
      cmd: [...cmd],
      ...(cwd === undefined ? {} : { cwd }),
      env: process.env,
      stdio: ["inherit", "inherit", "inherit"],
      windowsHide: true,
    }).exitCode,
};

/** The role's options, with the key file made absolute: the role runs in another folder. */
export function vaultUseRoleArgs(args: readonly string[]): string[] {
  const [backend, ...rest] = args;
  if (backend !== "sealed-file") throw new Error(USAGE);
  const out: string[] = [];
  let hasKey = false;
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === "--key-file" && rest[i + 1] !== undefined && !hasKey) {
      i += 1;
      hasKey = true;
      out.push(a, resolve(rest[i] ?? ""));
    } else if (a === "--systemd-credential" || a === "--start-empty") out.push(a);
    else throw new Error(USAGE);
  }
  if (!hasKey) throw new Error(USAGE);
  return out;
}

/** The gateway executable makes the store, in a role of its own: the CLI never writes a Vault. */
export function runVaultUse(args: readonly string[], deps: VaultUseDeps = DEFAULT_DEPS): void {
  const roleArgs = vaultUseRoleArgs(args);
  const launch = deps.resolveLaunch();
  if (!launch.ok) throw new Error(launch.message);
  process.exitCode = deps.run([...launch.cmd, "__nimbus-vault-setup", ...roleArgs], launch.cwd);
}
