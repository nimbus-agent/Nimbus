// Phase 12 slice 3: the Trivy connector's `Syncable`. `preflight()` is the readiness check (Task
// 3.1); `sync()` is one pass over the repositories under the filesystem roots (Task 3.3,
// `trivy-pass.ts`), through the rate limiter.
import { remoteUrlOf } from "../../ownership/repo-remote.ts";
import type { Syncable, SyncContext, SyncResult } from "../../sync/types.ts";
import type { TrivyRunner } from "../lazy-mesh/trivy-runner.ts";
import {
  runTrivyPass,
  TRIVY_PASS_SERVICE_ID,
  type TrivyPassDeps,
  trivyAbortedResult,
} from "./trivy-pass.ts";
import { type TrivyPreflightDeps, trivyPreflight } from "./trivy-preflight.ts";

export const TRIVY_SERVICE_ID = TRIVY_PASS_SERVICE_ID;
export const TRIVY_DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const INITIAL_SYNC_DEPTH_DAYS = 30;

export type TrivySyncableDeps = TrivyPreflightDeps &
  Omit<TrivyPassDeps, "remoteUrl" | "runner" | "removed"> & {
    readonly runner: Pick<TrivyRunner, "exclusive" | "isStopping" | "abortPass">;
    /** Test seam; production: {@link remoteUrlOf}. */
    readonly remoteUrl?: TrivyPassDeps["remoteUrl"];
  };

export function createTrivySyncable(deps: TrivySyncableDeps): Syncable {
  // Set once by `connector remove trivy`, never cleared: the removal unregisters this syncable, and
  // only a gateway start registers Trivy again (a new one). It covers the WHOLE invocation: a pass
  // still waiting on the rate limiter or the remote lookup, and any sync after the removal.
  let removed = false;
  const passDeps: TrivyPassDeps = {
    ...deps,
    remoteUrl: deps.remoteUrl ?? ((repo) => remoteUrlOf(repo)),
    removed: () => removed,
  };
  return {
    serviceId: TRIVY_SERVICE_ID,
    defaultIntervalMs: TRIVY_DEFAULT_INTERVAL_MS,
    initialSyncDepthDays: INITIAL_SYNC_DEPTH_DAYS,
    preflight: () => trivyPreflight(deps),
    // `connector remove trivy`: kill the live child and make every pass of this syncable write nothing.
    abortForRemoval: () => {
      removed = true;
      return deps.runner.abortPass();
    },
    async sync(ctx: SyncContext): Promise<SyncResult> {
      const t0 = performance.now();
      if (removed) return trivyAbortedResult(t0);
      await ctx.rateLimiter.acquire(TRIVY_SERVICE_ID);
      return runTrivyPass(ctx, passDeps);
    },
  };
}
