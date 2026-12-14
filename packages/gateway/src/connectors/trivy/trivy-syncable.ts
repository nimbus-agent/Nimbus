// Phase 12 slice 3: the Trivy connector's `Syncable`. `preflight()` is the readiness check (Task
// 3.1); `sync()` is one pass over the repositories under the filesystem roots (Task 3.3,
// `trivy-pass.ts`), through the rate limiter.
import { remoteUrlOf } from "../../ownership/repo-remote.ts";
import type { Syncable, SyncContext, SyncResult } from "../../sync/types.ts";
import type { TrivyRunner } from "../lazy-mesh/trivy-runner.ts";
import { runTrivyPass, TRIVY_PASS_SERVICE_ID, type TrivyPassDeps } from "./trivy-pass.ts";
import { type TrivyPreflightDeps, trivyPreflight } from "./trivy-preflight.ts";

export const TRIVY_SERVICE_ID = TRIVY_PASS_SERVICE_ID;
export const TRIVY_DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const INITIAL_SYNC_DEPTH_DAYS = 30;

export type TrivySyncableDeps = TrivyPreflightDeps &
  Omit<TrivyPassDeps, "remoteUrl" | "runner"> & {
    readonly runner: Pick<TrivyRunner, "exclusive" | "isStopping" | "abortPass">;
    /** Test seam; production: {@link remoteUrlOf}. */
    readonly remoteUrl?: TrivyPassDeps["remoteUrl"];
  };

export function createTrivySyncable(deps: TrivySyncableDeps): Syncable {
  const passDeps: TrivyPassDeps = {
    ...deps,
    remoteUrl: deps.remoteUrl ?? ((repo) => remoteUrlOf(repo)),
  };
  return {
    serviceId: TRIVY_SERVICE_ID,
    defaultIntervalMs: TRIVY_DEFAULT_INTERVAL_MS,
    initialSyncDepthDays: INITIAL_SYNC_DEPTH_DAYS,
    preflight: () => trivyPreflight(deps),
    // `connector remove trivy`: kill the live child and make the running pass write nothing.
    abortForRemoval: () => deps.runner.abortPass(),
    async sync(ctx: SyncContext): Promise<SyncResult> {
      await ctx.rateLimiter.acquire(TRIVY_SERVICE_ID);
      return runTrivyPass(ctx, passDeps);
    },
  };
}
