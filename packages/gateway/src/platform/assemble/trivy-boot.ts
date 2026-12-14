// Phase 12 slice 3: boot registration of the Trivy connector, out of the near-ceiling
// `scheduler-mesh.ts`. It registers only when `[trivy] enabled = true` (T1: the connector runs a
// user binary on a schedule, so it is opt-in), never in a demo-rooted gateway (I41), and only with
// a sandbox runner (without one nothing could confine the child). Enabling needs a restart.
import type { Database } from "bun:sqlite";
import { loadNimbusTrivyFromConfigDir, type NimbusTrivyToml } from "../../config/trivy-toml.ts";
import { createTrivyRunner, type TrivyRunner } from "../../connectors/lazy-mesh/trivy-runner.ts";
import { loadTrivyRootInputs } from "../../connectors/trivy/trivy-discovery.ts";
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
 * Registers the Trivy syncable and returns its sandboxed runner, or `undefined` when nothing
 * registered. The caller hands the runner's `killAll()` to gateway shutdown ({@link trivyShutdownOf}).
 */
export function registerTrivySyncable(args: {
  readonly syncScheduler: Pick<SyncScheduler, "register">;
  readonly localIndex: Pick<LocalIndex, "ensureConnectorSchedulerRegistration">;
  readonly paths: Pick<PlatformPaths, "configDir" | "sandboxDir" | "demo">;
  readonly sandboxRunner: SandboxRunner | undefined;
  readonly db: Database;
  readonly now?: () => number;
}): TrivyRunner | undefined {
  const { syncScheduler, localIndex, paths, sandboxRunner } = args;
  if (paths.demo === true || sandboxRunner === undefined) return undefined;
  const config = (): NimbusTrivyToml => loadNimbusTrivyFromConfigDir(paths.configDir);
  if (!config().enabled) return undefined;
  localIndex.ensureConnectorSchedulerRegistration(
    TRIVY_SERVICE_ID,
    TRIVY_DEFAULT_INTERVAL_MS,
    (args.now ?? Date.now)(),
  );
  const runner = createTrivyRunner({ db: args.db, sandbox: sandboxRunner, paths, config });
  syncScheduler.register(
    createTrivySyncable({
      config,
      cacheDir: trivyCachePath(paths),
      sandbox: sandboxRunner,
      runner,
      // Read per pass, with a read error kept apart from "no roots" (an unreadable config never
      // reads as an emptied root list, which would delete every finding).
      roots: () => loadTrivyRootInputs(paths.configDir),
    }),
  );
  return runner;
}

/** What gateway shutdown stops (a sidecar stop, run BEFORE the scheduler drains its running jobs). */
export interface TrivyShutdown {
  readonly runner: TrivyRunner;
  /** Kills the live Trivy child at once, so the scheduler's drain does not wait out a download. */
  stop(): void;
}

export function trivyShutdownOf(runner: TrivyRunner | undefined): TrivyShutdown | undefined {
  if (runner === undefined) return undefined;
  return { runner, stop: () => void runner.killAll() };
}
