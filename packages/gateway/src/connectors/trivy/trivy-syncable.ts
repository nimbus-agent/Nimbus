// Phase 12 slice 3: the Trivy connector's `Syncable`. Task 3.1 registers it and makes `preflight()`
// real; `sync()` is the no-op result until Task 3.3 adds the pass (the runner is Task 3.2).
import type { Syncable, SyncContext, SyncResult } from "../../sync/types.ts";
import { syncNoopResult } from "../../sync/types.ts";
import { type TrivyPreflightDeps, trivyPreflight } from "./trivy-preflight.ts";

export const TRIVY_SERVICE_ID = "trivy";
export const TRIVY_DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const INITIAL_SYNC_DEPTH_DAYS = 30;

export function createTrivySyncable(deps: TrivyPreflightDeps): Syncable {
  return {
    serviceId: TRIVY_SERVICE_ID,
    defaultIntervalMs: TRIVY_DEFAULT_INTERVAL_MS,
    initialSyncDepthDays: INITIAL_SYNC_DEPTH_DAYS,
    preflight: () => trivyPreflight(deps),
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await ctx.rateLimiter.acquire(TRIVY_SERVICE_ID);
      return syncNoopResult(cursor, t0);
    },
  };
}
