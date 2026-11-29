import { spawnSync } from "node:child_process";
import { win32 as pathWin32 } from "node:path";
import { type DistributionChannel, resolveDistributionChannel } from "@nimbus-dev/sdk";

/** The per-user key (and value) the Windows MSI writes: `scripts/windows/nimbus.wxs`, `NimbusPath`. */
export const MSI_MARKER_KEY = String.raw`HKCU\Software\Nimbus`;
export const MSI_MARKER_VALUE = "installed";

/** Runs `reg` and returns its exit status and stdout; injectable so a test needs no registry. */
export type RegQuery = (args: readonly string[]) => { status: number | null; stdout: string };

/**
 * `reg.exe` by absolute path under the Windows directory, never a `PATH` lookup: a writable
 * directory earlier on `PATH` could otherwise supply its own `reg` (Sonar S4036). Same resolution
 * as `lib/open-url.ts` uses for `rundll32.exe`.
 */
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

/**
 * True when the MSI's own registry marker (`HKCU\Software\Nimbus` `installed` = 1) is present.
 * Windows only; anything that goes wrong reads as "not installed by the MSI".
 */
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

export interface UpdateChannelProbe {
  /** The SDK resolver; injectable so a test does not depend on the process environment. */
  readonly resolve?: () => DistributionChannel | null;
  /** Corroboration for `msi`; injectable so a test needs no registry. */
  readonly msiInstalled?: () => boolean;
}

/**
 * The channel `nimbus update` should defer to, or `null` to run the normal GitHub check.
 *
 * The SDK resolver trusts `NIMBUS_DISTRIBUTION_CHANNEL` first. The MSI sets that variable per user
 * and does not always clear it on removal, and `install.ps1` installs into the same bin directory
 * — so a stale `msi` marker would tell an `install.ps1` user to "download the latest .msi". `msi` is
 * therefore honoured only while the MSI's own registry marker is also present; every other channel
 * is returned as resolved.
 */
export function resolveUpdateChannel(probe: UpdateChannelProbe = {}): DistributionChannel | null {
  const channel = (probe.resolve ?? resolveDistributionChannel)();
  if (channel !== "msi") return channel;
  return (probe.msiInstalled ?? readMsiInstalledMarker)() ? "msi" : null;
}
