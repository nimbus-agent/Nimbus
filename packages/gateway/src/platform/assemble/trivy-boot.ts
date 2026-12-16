// Phase 12 slice 3: boot registration of the Trivy connector, out of the near-ceiling
// `scheduler-mesh.ts`. It registers only when `[trivy] enabled = true` (T1: the connector runs a
// user binary on a schedule, so it is opt-in), never in a demo-rooted gateway (I41), and only with
// a sandbox runner (without one nothing could confine the child), and only while the org connector
// allowlist admits `trivy` (I22, read at boot as for every syncable). Enabling needs a restart. At
// registration a pause the connector's own preflight recorded is lifted, so the first run re-checks.
import type { Database } from "bun:sqlite";
import { loadNimbusTrivyFromConfigDir, type NimbusTrivyToml } from "../../config/trivy-toml.ts";
import { getConnectorHealth, transitionHealth } from "../../connectors/health.ts";
import { createTrivyRunner, type TrivyRunner } from "../../connectors/lazy-mesh/trivy-runner.ts";
import { loadTrivyRootInputs } from "../../connectors/trivy/trivy-discovery.ts";
import { isTrivyPreflightReason, trivyCachePath } from "../../connectors/trivy/trivy-preflight.ts";
import {
  createTrivySyncable,
  TRIVY_DEFAULT_INTERVAL_MS,
  TRIVY_SERVICE_ID,
} from "../../connectors/trivy/trivy-syncable.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import { loadSchedulerState, setPaused } from "../../sync/scheduler-store.ts";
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
  /**
   * The org connector allowlist (I22). Trivy downloads from its registries, so a policy `allow`
   * that omits `trivy` blocks it as it blocks a catalog connector: no row, no runner, no syncable.
   * The caller also hands the policy-filtered registrar as `syncScheduler`.
   */
  readonly isConnectorAllowed: (serviceId: string) => boolean;
  readonly now?: () => number;
}): TrivyRunner | undefined {
  const { syncScheduler, localIndex, paths, sandboxRunner } = args;
  if (paths.demo === true || sandboxRunner === undefined) return undefined;
  if (!args.isConnectorAllowed(TRIVY_SERVICE_ID)) return undefined;
  const config = (): NimbusTrivyToml => loadNimbusTrivyFromConfigDir(paths.configDir);
  if (!config().enabled) return undefined;
  const now = (args.now ?? Date.now)();
  localIndex.ensureConnectorSchedulerRegistration("trivy", TRIVY_DEFAULT_INTERVAL_MS, now);
  clearTrivyPreflightPause(args.db);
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

/**
 * Lifts a Trivy pause that the connector's own readiness check recorded (not installed, no
 * database, a sandbox that cannot confine it, switched off), so the first run after a restart
 * re-evaluates: the owner who installed Trivy or placed a database since then needs no `connector
 * resume`, and a still-unready Trivy is paused again by that run's preflight. A pause is lifted only
 * when its recorded reason is, in full, one of the preflight reasons; an owner's `nimbus connector
 * pause` records none and stays. Returns whether a pause was lifted.
 */
export function clearTrivyPreflightPause(db: Database): boolean {
  const row = loadSchedulerState(db, TRIVY_SERVICE_ID);
  if (row?.paused !== 1) return false;
  if (!isTrivyPreflightReason(getConnectorHealth(db, TRIVY_SERVICE_ID).lastError)) return false;
  setPaused(db, TRIVY_SERVICE_ID, false);
  transitionHealth(db, TRIVY_SERVICE_ID, { type: "resumed" });
  return true;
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
