import { createDataProfileSyncable } from "../connectors/data-profile-sync.ts";
import { createGreatExpectationsSyncable } from "../connectors/great-expectations-sync.ts";
import type { LazyConnectorMesh } from "../connectors/lazy-mesh/index.ts";
import { createLocaldbSyncable } from "../connectors/localdb-sync.ts";
import { createStorybookSyncable } from "../connectors/storybook-sync.ts";
import type { SyncScheduler } from "../sync/scheduler.ts";

/** The local-data connectors (local databases, Storybook, data profiling, Great Expectations): moved out of `assemble-sync-registrations.ts`, which is over its size limit. */
export function registerLocalDataSyncables(
  syncScheduler: Pick<SyncScheduler, "register">,
  connectorMesh: LazyConnectorMesh,
): void {
  syncScheduler.register(
    createLocaldbSyncable({
      ensureLocaldbMcpRunning: () => connectorMesh.ensurePhase3BundleRunning(),
    }),
  );
  syncScheduler.register(
    createStorybookSyncable({
      ensureStorybookMcpRunning: () => connectorMesh.ensurePhase3BundleRunning(),
    }),
  );
  syncScheduler.register(
    createDataProfileSyncable({
      ensureDataprofileMcpRunning: () => connectorMesh.ensurePhase3BundleRunning(),
    }),
  );
  syncScheduler.register(
    createGreatExpectationsSyncable({
      ensureGreatExpectationsMcpRunning: () => connectorMesh.ensurePhase3BundleRunning(),
    }),
  );
}
