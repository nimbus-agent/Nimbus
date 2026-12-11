import type { FeatureFlagBinding } from "../metrics/dora-config.ts";
import type { Syncable } from "../sync/types.ts";
import { createFlagsmithSyncable } from "./flagsmith-sync.ts";
import { createLaunchdarklySyncable } from "./launchdarkly-sync.ts";
import { createSplitSyncable } from "./split-sync.ts";
import { createStatsigSyncable } from "./statsig-sync.ts";
import { createUnleashSyncable } from "./unleash-sync.ts";

/**
 * Registers the feature-flag syncables: LaunchDarkly, Flagsmith, Unleash, Split and Statsig (S2b,
 * gateway-only). LaunchDarkly and Flagsmith index per-environment on/off (`env_states`) and, with
 * `catalog: true`, segments, experiments and environments; the four MCP-backed ones first ensure the
 * phase-3 bundle their MCP server runs in. An unconfigured one is skipped by the scheduler's configured check.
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
