import { expect, test } from "bun:test";

import { createAirflowSyncable } from "./airflow-sync.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";

const vault = createStubVault({
  "airflow.base_url": "https://airflow.example",
  "airflow.username": "u",
  "airflow.password": "p",
});

function setup(taskInstancesOnly: boolean) {
  const db = createMemoryIndexDb();
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const path = new URL(urlFromFetchInput(input)).pathname;
    const down = taskInstancesOnly ? "/taskInstances" : "/dagRuns";
    if (path.endsWith(down)) throw new TypeError("network down");
    if (path.endsWith("/dagRuns")) {
      return Response.json({ dag_runs: [{ dag_id: "etl", dag_run_id: "r1", state: "failed" }] });
    }
    return Response.json({ dags: [{ dag_id: "etl" }], total_entries: 1 });
  }) as typeof fetch;
  const sync = () =>
    createAirflowSyncable({ ensureAirflowMcpRunning: async () => {} }).sync(
      syncTestContext(db, vault, "airflow"),
      null,
    );
  const types = () =>
    db
      .query("SELECT type FROM item WHERE service = 'airflow' ORDER BY type")
      .all()
      .map((r) => (r as { type: string }).type);
  return { sync, types };
}

describeWithFetchRestore("airflow run pass when the network drops", () => {
  test("a rejected run listing still reports the DAGs as synced", async () => {
    const s = setup(false);
    const r = await s.sync();
    expect(r.itemsUpserted).toBe(1);
    expect(s.types()).toHaveLength(1);
  });

  test("a rejected failed-task listing still indexes the runs", async () => {
    const s = setup(true);
    const r = await s.sync();
    expect(r.itemsUpserted).toBe(2);
    expect(s.types()).toContain("dag_run");
  });
});
