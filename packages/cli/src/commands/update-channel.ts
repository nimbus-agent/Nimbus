import { spawnSync } from "node:child_process";
import { type DistributionChannel, resolveDistributionChannel } from "@nimbus-dev/sdk";

/** The per-user key (and value) the Windows MSI writes: `scripts/windows/nimbus.wxs`, `NimbusPath`. */
export const MSI_MARKER_KEY = String.raw`HKCU\Software\Nimbus`;
export const MSI_MARKER_VALUE = "installed";

/**
 * True when the MSI's own registry marker (`HKCU\Software\Nimbus` `installed` = 1) is present.
 * Windows only; anything that goes wrong reads as "not installed by the MSI".
 */
/** Runs `reg` and returns its exit status and stdout; injectable so a test needs no registry. */
export type RegQuery = (args: readonly string[]) => { status: number | null; stdout: string };

const realRegQuery: RegQuery = (args) => {
  const res = spawnSync("reg", [...args], { encoding: "utf8", windowsHide: true, timeout: 5_000 });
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
