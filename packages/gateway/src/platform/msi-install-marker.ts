import { spawnSync } from "node:child_process";
import { win32 as pathWin32 } from "node:path";

/**
 * Whether the Windows MSI that set `NIMBUS_DISTRIBUTION_CHANNEL=msi` is still the install.
 *
 * The MSI sets that variable per user and does not always clear it on removal, and `install.ps1`
 * installs into the same bin directory — so a stale `msi` value must not, on its own, switch the
 * updater off. The MSI's own registry marker (`scripts/windows/nimbus.wxs`: `HKCU\Software\Nimbus`,
 * DWORD `installed` = 1) is the corroboration.
 *
 * Mirrors `packages/cli/src/commands/update-channel.ts` (the CLI's copy of the same rule): the CLI
 * reaches the gateway over IPC only and the gateway imports nothing from the CLI, so both packages
 * carry it. Change one, change the other.
 */

export const MSI_MARKER_KEY = String.raw`HKCU\Software\Nimbus`;
export const MSI_MARKER_VALUE = "installed";

/** Runs `reg` and returns its exit status and stdout; injectable so a test needs no registry. */
export type RegQuery = (args: readonly string[]) => { status: number | null; stdout: string };

/** `reg.exe` by absolute path under the Windows directory, never a `PATH` lookup (Sonar S4036). */
export function regExePath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const systemRoot = env["SystemRoot"] ?? env["windir"] ?? String.raw`C:\Windows`;
  return pathWin32.join(systemRoot, "System32", "reg.exe");
}

const realRegQuery: RegQuery = (args) => {
  const res = spawnSync(regExePath(), [...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5_000,
  });
  return { status: res.status, stdout: res.stdout ?? "" };
};

/** True when `HKCU\Software\Nimbus` `installed` = 1. Windows only; any failure reads as false. */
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
