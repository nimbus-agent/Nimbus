import { describe, expect, test } from "bun:test";

import type { Syncable, SyncContext } from "../sync/types.ts";
import { registerDataPlatformSyncables } from "./assemble-sync-registrations-data-platform.ts";

function record(): { syncables: Syncable[]; hooks: () => number } {
  const syncables: Syncable[] = [];
  let hooks = 0;
  registerDataPlatformSyncables({ register: (s) => void syncables.push(s) }, () => {
    hooks += 1;
    return Promise.resolve();
  });
  return { syncables, hooks: () => hooks };
}

/** A context whose every member answers "nothing configured", so a sync stops right after its ensure hook. */
function emptyCtx(): SyncContext {
  return new Proxy({}, { get: () => () => Promise.resolve(null) }) as unknown as SyncContext;
}

describe("registerDataPlatformSyncables", () => {
  test("registers the warehouse, BI and ML platforms in order, running no hook at registration", () => {
    const { syncables, hooks } = record();
    expect(syncables.map((s) => s.serviceId)).toEqual([
      "dbt",
      "metabase",
      "snowflake",
      "tableau",
      "looker",
      "powerbi",
      "superset",
      "databricks",
      "mlflow",
    ]);
    expect(hooks()).toBe(0);
  });

  test("only the platforms with a bundled server start the phase-3 bundle on sync", async () => {
    const { syncables, hooks } = record();
    const started: string[] = [];
    for (const s of syncables) {
      const before = hooks();
      // What a sync does after its ensure hook is not under test; only that the hook ran.
      await s.sync(emptyCtx(), null).catch(() => undefined);
      if (hooks() > before) started.push(s.serviceId);
    }
    expect(started).toEqual(["dbt", "metabase", "superset", "databricks", "mlflow"]);
  });
});
