import {
  channelUpgradeHint,
  type DistributionChannel,
  resolveDistributionChannel,
} from "@nimbus-dev/sdk";
import type { Logger } from "pino";
import type { NimbusUpdaterToml } from "../config/nimbus-toml.ts";
import { processEnvGet } from "../platform/env-access.ts";
import { readMsiInstalledMarker } from "../platform/msi-install-marker.ts";
import { derivePlatformTarget } from "./platform-target.ts";
import { loadUpdaterPublicKey } from "./public-key.ts";
import type { PlatformTarget } from "./types.ts";
import { Updater, type UpdaterEmit, type UpdaterOptions } from "./updater.ts";

const DEFAULT_TIMEOUT_MS = 30_000;

export interface CreateUpdaterFromConfigArgs {
  updaterCfg: NimbusUpdaterToml;
  currentVersion: string;
  emit: UpdaterEmit;
  logger: Logger;
  /** Production: `buildUpdateAuditRecorder(db, logger)` (update-audit.ts). Optional for tests. */
  recordUpdateEvent?: UpdaterOptions["recordUpdateEvent"];
  _platformOverride?: PlatformTarget | undefined;
  _forceUnsupported?: boolean;
  /** Test seam: override the detected distribution channel. */
  _channelOverride?: DistributionChannel | null;
  /** Test seam: whether the MSI's own registry marker is present (corroborates a `msi` channel). */
  _msiInstalledOverride?: () => boolean;
  /**
   * Called with a one-line reason whenever no updater is built, so `updater.*` can say WHY
   * instead of a bare `ERR_UPDATER_NOT_CONFIGURED` (the CLI defers its `msi` decision to this).
   */
  onUnavailable?: (reason: string) => void;
}

/**
 * The channel the updater defers to, or `null` to self-update. A `msi` value is honoured only while
 * the MSI's registry marker is present (see `platform/msi-install-marker.ts`): a stale per-user
 * `NIMBUS_DISTRIBUTION_CHANNEL=msi` left after an `install.ps1` install must not disable the updater,
 * or `nimbus update --check` fails with `ERR_UPDATER_NOT_CONFIGURED` while the CLI (same rule) asks.
 */
export function effectiveChannel(
  channel: DistributionChannel | null,
  msiInstalled: () => boolean = readMsiInstalledMarker,
): DistributionChannel | null {
  if (channel !== "msi") return channel;
  return msiInstalled() ? "msi" : null;
}

export function createUpdaterFromConfig(args: CreateUpdaterFromConfigArgs): Updater | undefined {
  const { updaterCfg, currentVersion, emit, logger } = args;

  const unavailable = (reason: string): undefined => {
    args.onUnavailable?.(reason);
    return undefined;
  };

  if (!updaterCfg.enabled) {
    // `parseNimbusUpdaterToml` forces `enabled = false` for this env var whatever the file says,
    // so name the actual cause rather than blaming nimbus.toml.
    return unavailable(
      processEnvGet("NIMBUS_UPDATER_DISABLE") === "1"
        ? "self-update is off (NIMBUS_UPDATER_DISABLE=1 in the gateway's environment)"
        : "self-update is off ([updater] enabled = false in nimbus.toml)",
    );
  }

  const channel = effectiveChannel(
    args._channelOverride === undefined ? resolveDistributionChannel() : args._channelOverride,
    args._msiInstalledOverride,
  );
  if (channel !== null) {
    logger.info(
      { channel },
      "updater: package-manager install detected; self-update disabled (manage via the package manager)",
    );
    return unavailable(channelUpgradeHint(channel));
  }

  const target = args._forceUnsupported
    ? undefined
    : (args._platformOverride ?? derivePlatformTarget());
  if (target === undefined) {
    logger.warn(
      { platform: process.platform, arch: process.arch },
      "updater: unsupported platform/arch combo; auto-update disabled for this host",
    );
    return unavailable(`no self-update build for ${process.platform}/${process.arch}`);
  }

  // No `invokeInstaller`: no per-OS installer ships yet, so `applyUpdate` refuses with
  // ERR_UPDATER_INSTALL_UNSUPPORTED rather than reporting an install that never happened.
  // Any installer added here must deliver the Linux sandbox helper (`nimbus-sandbox-helper`, found
  // beside the gateway) too: the update manifest carries only the gateway binary, so an updater that
  // replaced just that file would leave a connector that declares a network with no per-host filter.
  const opts: UpdaterOptions = {
    currentVersion,
    manifestUrl: updaterCfg.url,
    publicKey: loadUpdaterPublicKey(),
    target,
    emit,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  if (args.recordUpdateEvent !== undefined) {
    opts.recordUpdateEvent = args.recordUpdateEvent;
  }
  return new Updater(opts);
}
