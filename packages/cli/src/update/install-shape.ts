import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

/** Where this CLI runs from, which decides how it can be updated. */
export type InstallShape = {
  readonly platform: string;
  readonly execPath: string;
  /** Set by the AppImage runtime, to the path of the `.AppImage` file. */
  readonly appImage: string | undefined;
  readonly home: string;
  readonly localAppData: string | undefined;
};

export function currentInstallShape(): InstallShape {
  return {
    platform: process.platform,
    execPath: process.execPath,
    appImage: process.env["APPIMAGE"],
    home: homedir(),
    localAppData: process.env["LOCALAPPDATA"],
  };
}

/** The directory install.sh / install.ps1 install into, or undefined when it cannot be named. */
export function scriptInstallDir(shape: InstallShape): string | undefined {
  if (shape.platform === "win32") {
    const lad = shape.localAppData;
    if (lad === undefined || lad === "") return undefined;
    return win32.join(lad, "Programs", "Nimbus", "bin");
  }
  if (shape.home === "") return undefined;
  return posix.join(shape.home, ".local", "bin");
}

/** A POSIX path's real path when it exists here, else the path resolved POSIX-style. */
function realOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return posix.resolve(p);
  }
}

/**
 * True when this CLI is the one install.sh / install.ps1 installed: it runs from that script's
 * directory. Never for an AppImage (its CLI runs from a mount). Windows compares case-insensitively;
 * POSIX compares real paths, so a symlinked home still matches.
 */
export function isScriptInstall(shape: InstallShape): boolean {
  if (shape.appImage !== undefined && shape.appImage !== "") return false;
  const dir = scriptInstallDir(shape);
  if (dir === undefined) return false;
  if (shape.platform === "win32") {
    const here = win32.dirname(win32.resolve(shape.execPath));
    return here.toLowerCase() === win32.resolve(dir).toLowerCase();
  }
  const here = posix.dirname(realOrResolved(shape.execPath));
  return here === realOrResolved(dir);
}

/** The path of the CLI that the install script installs, for the restart after an update. */
export function installedCliPath(shape: InstallShape): string | undefined {
  const dir = scriptInstallDir(shape);
  if (dir === undefined) return undefined;
  return shape.platform === "win32" ? win32.join(dir, "nimbus.exe") : posix.join(dir, "nimbus");
}

/**
 * The Windows MSI's own registry marker, `HKCU\Software\Nimbus` DWORD `installed` = 1 — the same
 * key and value the gateway reads (`platform/msi-install-marker.ts`; a test pins them equal). The
 * MSI installs into the same directory install.ps1 does, so without this check `nimbus update`
 * would overwrite an MSI's files.
 */
export const MSI_MARKER_KEY = String.raw`HKCU\Software\Nimbus`;
export const MSI_MARKER_VALUE = "installed";

export type RegQuery = (args: readonly string[]) => { status: number | null; stdout: string };

const realRegQuery: RegQuery = (args) => {
  const systemRoot = process.env["SystemRoot"] ?? process.env["windir"] ?? String.raw`C:\Windows`;
  const res = spawnSync(win32.join(systemRoot, "System32", "reg.exe"), [...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5_000,
  });
  return { status: res.status, stdout: res.stdout ?? "" };
};

export function readMsiInstalledMarker(
  platform: string = process.platform,
  regQuery: RegQuery = realRegQuery,
): boolean {
  if (platform !== "win32") return false;
  try {
    const res = regQuery(["query", MSI_MARKER_KEY, "/v", MSI_MARKER_VALUE]);
    if (res.status !== 0) return false;
    return /\binstalled\s+REG_DWORD\s+0x1\b/i.test(res.stdout);
  } catch {
    return false;
  }
}
