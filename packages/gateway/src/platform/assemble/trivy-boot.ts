// Phase 12 slice 3: boot registration of the Trivy connector, out of the near-ceiling
// `scheduler-mesh.ts`. It registers only when `[trivy] enabled = true` (T1: the connector runs a
// user binary on a schedule, so it is opt-in), never in a demo-rooted gateway (I41), and only with
// a sandbox runner (without one nothing could confine the child). Enabling needs a restart.
import { loadNimbusTrivyFromConfigDir } from "../../config/trivy-toml.ts";
import { trivyCachePath } from "../../connectors/trivy/trivy-preflight.ts";
import {
  createTrivySyncable,
  TRIVY_DEFAULT_INTERVAL_MS,
  TRIVY_SERVICE_ID,
} from "../../connectors/trivy/trivy-syncable.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import type { PlatformPaths } from "../paths.ts";
import type { SandboxRunner } from "../sandbox/sandbox-runner.ts";

/**
 * Registers the Trivy syncable; returns whether it did. SEAM (Task 3.2): the runner's `killAll()`
 * joins the gateway shutdown beside the iac-cost runner's once the runner exists.
 */
export function registerTrivySyncable(args: {
  readonly syncScheduler: Pick<SyncScheduler, "register">;
  readonly localIndex: Pick<LocalIndex, "ensureConnectorSchedulerRegistration">;
  readonly paths: Pick<PlatformPaths, "configDir" | "sandboxDir" | "demo">;
  readonly sandboxRunner: SandboxRunner | undefined;
  readonly now?: () => number;
}): boolean {
  const { syncScheduler, localIndex, paths, sandboxRunner } = args;
  if (paths.demo === true || sandboxRunner === undefined) return false;
  if (!loadNimbusTrivyFromConfigDir(paths.configDir).enabled) return false;
  localIndex.ensureConnectorSchedulerRegistration(
    TRIVY_SERVICE_ID,
    TRIVY_DEFAULT_INTERVAL_MS,
    (args.now ?? Date.now)(),
  );
  syncScheduler.register(
    createTrivySyncable({
      config: () => loadNimbusTrivyFromConfigDir(paths.configDir),
      cacheDir: trivyCachePath(paths),
      sandbox: sandboxRunner,
    }),
  );
  return true;
}
