import type { FeatureFlagBinding } from "../metrics/dora-config.ts";
import type { Syncable } from "../sync/types.ts";
import { createFlagsmithSyncable } from "./flagsmith-sync.ts";
import { createLaunchdarklySyncable } from "./launchdarkly-sync.ts";
import { createSplitSyncable } from "./split-sync.ts";
import { createStatsigSyncable } from "./statsig-sync.ts";
import { createUnleashSyncable } from "./unleash-sync.ts";

/**
 * Registers the feature-flag syncables: LaunchDarkly, Flagsmith, Unleash and Split. Each indexes flag
 * DEFINITIONS only (per-environment state is a live read), and each first ensures the phase-3 bundle its
 * MCP server runs in. An unconfigured one is skipped by the scheduler's configured check.
 */
export function registerFlagSyncables(
  scheduler: { register(syncable: Syncable): void },
  ensurePhase3BundleRunning: () => Promise<void>,
  /** The `feature_flags` bindings, for Unleash's per-flag change times (absent: none read). */
  flagBindings?: () => readonly FeatureFlagBinding[],
): void {
  scheduler.register(
    createLaunchdarklySyncable({
      ensureLaunchdarklyMcpRunning: ensurePhase3BundleRunning,
      catalog: true,
    }),
  );
  scheduler.register(
    createFlagsmithSyncable({
      ensureFlagsmithMcpRunning: ensurePhase3BundleRunning,
      catalog: true,
    }),
  );
  scheduler.register(
    createUnleashSyncable({
      ensureUnleashMcpRunning: ensurePhase3BundleRunning,
      ...(flagBindings === undefined ? {} : { flagBindings }),
    }),
  );
  scheduler.register(createSplitSyncable({ ensureSplitMcpRunning: ensurePhase3BundleRunning }));
  scheduler.register(createStatsigSyncable());
}
