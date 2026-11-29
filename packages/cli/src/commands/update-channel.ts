import { type DistributionChannel, resolveDistributionChannel } from "@nimbus-dev/sdk";

/**
 * The channel `nimbus update` answers locally (with that channel's upgrade hint), or `null` to ask
 * the gateway's updater.
 *
 * Every package-manager channel is answered here, as before. `msi` is NOT: the MSI sets
 * `NIMBUS_DISTRIBUTION_CHANNEL=msi` per user and does not always clear it, and `install.ps1`
 * installs into the same bin directory, so the value alone cannot say the MSI is still the install.
 * The gateway decides that, from the MSI's own registry marker (`platform/msi-install-marker.ts`
 * in the gateway), and when it is the install the gateway refuses `updater.*` with the MSI hint as
 * the reason. One decision, one place: the CLI and the gateway can no longer disagree about a stale
 * marker (the CLI's environment and the gateway's may differ).
 */
export function resolveUpdateChannel(
  resolve: () => DistributionChannel | null = resolveDistributionChannel,
): DistributionChannel | null {
  const channel = resolve();
  return channel === "msi" ? null : channel;
}
