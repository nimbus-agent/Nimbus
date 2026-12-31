import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";

/** A copy whose package manager needs no administrator password, so `nimbus update` can run it. */
export interface ManagedInstall {
  readonly manager: "homebrew" | "scoop";
  /** `brew`, or Scoop's own script. */
  readonly program: string;
  /** The manager's own link to the CLI. It names the new version after an update; the path this CLI
   * runs from names the old one, which the manager may have deleted. */
  readonly cli: string;
}

const CELLAR = /^(\/.+)\/Cellar\/nimbus\/[^/]+\/bin\/nimbus$/;
const SCOOP_APP = /^(.+)\\apps\\nimbus\\[^\\]+\\nimbus\.exe$/i;

/**
 * The install this CLI runs from, worked out from its real path and nothing else: a channel named by
 * the environment says nothing about where the manager is. `undefined` when the layout is not the
 * usual one or the manager is not where it belongs; the caller then prints the command, as for every
 * other package manager.
 */
export function managedInstall(
  platform: string,
  execPath: string,
  exists: (path: string) => boolean = existsSync,
): ManagedInstall | undefined {
  const found = platform === "win32" ? scoopInstall(execPath) : homebrewInstall(execPath);
  return found !== undefined && exists(found.program) && exists(found.cli) ? found : undefined;
}

function homebrewInstall(execPath: string): ManagedInstall | undefined {
  const prefix = CELLAR.exec(execPath)?.[1];
  if (prefix === undefined) return undefined;
  return {
    manager: "homebrew",
    program: posix.join(prefix, "bin", "brew"),
    cli: posix.join(prefix, "bin", "nimbus"),
  };
}

function scoopInstall(execPath: string): ManagedInstall | undefined {
  const root = SCOOP_APP.exec(execPath)?.[1];
  if (root === undefined) return undefined;
  return {
    manager: "scoop",
    program: win32.join(root, "apps", "scoop", "current", "bin", "scoop.ps1"),
    cli: win32.join(root, "apps", "nimbus", "current", "nimbus.exe"),
  };
}
