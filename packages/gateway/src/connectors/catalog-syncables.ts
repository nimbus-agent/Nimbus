// The gateway-side syncables with no MCP spawn to wire: the data-quality tools (Monte Carlo, Bigeye),
// the Backstage catalog (Phase 8 S1c) and the Prometheus alerts. Kept out of `platform/assemble-sync-registrations.ts`, a
// baselined file.

import type { SyncScheduler } from "../sync/scheduler.ts";
import { createBackstageSyncable } from "./backstage-sync.ts";
import { createBigeyeSyncable } from "./bigeye-sync.ts";
import { createMonteCarloSyncable } from "./monte-carlo-sync.ts";
import { createPrometheusSyncable } from "./prometheus-sync.ts";

export function registerCatalogAndQualitySyncables(
  scheduler: Pick<SyncScheduler, "register">,
): void {
  scheduler.register(createMonteCarloSyncable());
  scheduler.register(createBigeyeSyncable());
  scheduler.register(createBackstageSyncable());
  scheduler.register(createPrometheusSyncable());
}
