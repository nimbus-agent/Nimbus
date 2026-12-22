import { createDatabricksSyncable } from "../connectors/databricks-sync.ts";
import { createDbtSyncable } from "../connectors/dbt-sync.ts";
import { createLookerSyncable } from "../connectors/looker-sync.ts";
import { createMetabaseSyncable } from "../connectors/metabase-sync.ts";
import { createMlflowSyncable } from "../connectors/mlflow-sync.ts";
import { createPowerBiSyncable } from "../connectors/powerbi-sync.ts";
import { createSnowflakeSyncable } from "../connectors/snowflake-sync.ts";
import { createSupersetSyncable } from "../connectors/superset-sync.ts";
import { createTableauSyncable } from "../connectors/tableau-sync.ts";
import type { SyncScheduler } from "../sync/scheduler.ts";

/** The warehouse, BI and ML platform connectors, registered in this order. */
export function registerDataPlatformSyncables(
  syncScheduler: Pick<SyncScheduler, "register">,
  phase3: () => Promise<void>,
): void {
  syncScheduler.register(createDbtSyncable({ ensureDbtMcpRunning: phase3 }));
  syncScheduler.register(createMetabaseSyncable({ ensureMetabaseMcpRunning: phase3 }));
  syncScheduler.register(createSnowflakeSyncable());
  syncScheduler.register(createTableauSyncable());
  syncScheduler.register(createLookerSyncable());
  syncScheduler.register(createPowerBiSyncable());
  syncScheduler.register(createSupersetSyncable({ ensureSupersetMcpRunning: phase3 }));
  syncScheduler.register(createDatabricksSyncable({ ensureDatabricksMcpRunning: phase3 }));
  syncScheduler.register(createMlflowSyncable({ ensureMlflowMcpRunning: phase3 }));
}
