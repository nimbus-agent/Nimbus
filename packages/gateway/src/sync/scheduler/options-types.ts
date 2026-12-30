/** What a `SyncScheduler` can be constructed with beyond its context and config. */

import type { SchedulerStateRepository } from "../scheduler-state-repository.ts";
import type { SyncResult } from "../types.ts";

export type SyncSchedulerOptions = {
  notify?: (title: string, body: string) => Promise<void>;
  random?: () => number;
  /** The clock of the progress record. */
  now?: () => number;
  onConnectorSyncSuccess?: (serviceId: string, result: SyncResult, durationMs: number) => void;
  connectivityProbeHost?: string;
  isOnline?: () => Promise<boolean>;
  initialOnline?: boolean;
  schedulerStateRepository?: SchedulerStateRepository;
  /**
   * Appends ONE `sync` egress row per RUN, immediately before `connector.sync(...)` in
   * `runJob`. Optional so existing tests/callers construct unchanged; when absent, this
   * scheduler instance appends nothing — an omitted closure is that explicit "no egress from
   * here" decision, the same shape as `NULL_EGRESS_SINK` elsewhere. Throwing aborts the run —
   * fail-closed, no row means no sync.
   */
  appendSyncEgress?: (row: { destination: string; sourceType: "sync"; method: string }) => void;
  /**
   * A scheduler that must never run a job — a demo-rooted gateway (invariant I41). `forceSync`
   * rejects; `register`, `start`, `tick` and `pump` do nothing.
   */
  syncDisabled?: boolean;
};
