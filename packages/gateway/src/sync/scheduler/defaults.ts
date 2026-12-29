import type { SyncSchedulerConfig } from "../types.ts";

export const DEFAULT_SCHEDULER_CONFIG: SyncSchedulerConfig = {
  maxConcurrentSyncs: 3,
  catchUpOnRestart: false,
};

export class SyncDisabledError extends Error {
  constructor(serviceId: string) {
    super(`ERR_SYNC_DISABLED: syncing is disabled in this gateway, so ${serviceId} cannot sync`);
    this.name = "SyncDisabledError";
  }
}
