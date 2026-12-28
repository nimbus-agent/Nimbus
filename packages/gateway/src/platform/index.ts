import { platform } from "node:os";

import { InvalidProfileNameError } from "../config/active-profile.ts";
import { PlatformInitError } from "./errors.ts";

export { PlatformInitError } from "./errors.ts";
export type { LinuxVaultState } from "./linux.ts";
export type { PlatformPaths } from "./paths.ts";
export type {
  AutostartManager,
  NotificationService,
  PlatformServices,
} from "./types.ts";

/** What the Linux keyring preflight says now, for the sealed vault's setup role. */
export async function linuxKeyringState(): Promise<import("./linux.ts").LinuxVaultState> {
  return (await import("./linux.ts")).probeLinuxVault().state;
}

/** What a boot failure is reported as; these two already say it, and no OS dependency is missing. */
export function asPlatformInitError(err: unknown, p: NodeJS.Platform = platform()): Error {
  if (err instanceof PlatformInitError || err instanceof InvalidProfileNameError) {
    return err;
  }
  return new PlatformInitError(
    `Failed to initialize platform services on ${p}. ` +
      `Ensure all OS dependencies are available. Cause: ${String(err)}`,
  );
}

export async function createPlatformServices(
  paths: import("./paths.ts").PlatformPaths,
): Promise<import("./types.ts").PlatformServices> {
  const p = platform();
  try {
    switch (p) {
      case "win32":
        return await (await import("./win32.ts")).create(paths);
      case "darwin":
        return await (await import("./darwin.ts")).create(paths);
      case "linux":
        return await (await import("./linux.ts")).create(paths);
      default:
        throw new PlatformInitError(`Unsupported platform: ${p}`);
    }
  } catch (err) {
    throw asPlatformInitError(err, p);
  }
}
