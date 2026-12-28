import { createDataProfileSyncable } from "../connectors/data-profile-sync.ts";
import { createGreatExpectationsSyncable } from "../connectors/great-expectations-sync.ts";
import { createLocaldbSyncable } from "../connectors/localdb-sync.ts";
import { createStorybookSyncable } from "../connectors/storybook-sync.ts";
import type { SyncScheduler } from "../sync/scheduler.ts";
import { syncNeedsNoChild } from "../sync/types.ts";

/** The local-data connectors (local databases, Storybook, data profiling, Great Expectations): moved out of `assemble-sync-registrations.ts`, which is over its size limit. */
export function registerLocalDataSyncables(syncScheduler: Pick<SyncScheduler, "register">): void {
  syncScheduler.register(
    createLocaldbSyncable({
      ensureLocaldbMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createStorybookSyncable({
      ensureStorybookMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createDataProfileSyncable({
      ensureDataprofileMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createGreatExpectationsSyncable({
      ensureGreatExpectationsMcpRunning: syncNeedsNoChild,
    }),
  );
}
