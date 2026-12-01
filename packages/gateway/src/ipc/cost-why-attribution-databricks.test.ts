import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { NimbusCostDatabricksConfig } from "../config/cost-databricks-toml.ts";
import type { CostLine } from "../finops/cost-line.ts";
import { replaceCostLines } from "../finops/cost-line-store.ts";
import { COST_SYNC_CURSOR_PREFIXES, encodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import { databricksUsageLines } from "../finops/databricks-usage-lines.ts";
import { LocalIndex } from "../index/local-index.ts";
import { setSchedulerCursor, upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { costWhyDatabricksAttribution } from "./cost-why-attribution-databricks.ts";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => db.close());

const RANGE = { fromDay: "2026-11-07", toDay: "2026-11-20", label: "last 14 days" };
const HOST = "dbc-1.cloud.databricks.com";

function bill(provider = "databricks", serviceName = "Jobs Compute"): CostLine {
  return {
    source: "focus",
    provider,
    billingAccountId: "acct",
    billingPeriod: "2026-11",
    chargeDay: "2026-11-10",
    subAccountId: null,
    subAccountName: null,
    serviceName,
    serviceCategory: null,
    regionId: null,
    resourceId: null,
    resourceName: null,
    skuId: null,
    chargeCategory: "usage",
    billedCost: 30,
    effectiveCost: 30,
    currency: "USD",
    tags: {},
    repo: null,
    workflow: null,
    model: null,
    importId: "focus:1",
  };
}

function storeUsage(): void {
  const lines = databricksUsageLines(
    [
      {
        usage_date: "2026-11-10",
        workspace_id: "123",
        attribution: "job:42",
        attribution_kind: "job",
        sku: "JOBS",
        dbus: "4",
        list_usd: "1.00",
      },
    ],
    HOST,
    "2026-11",
  ).lines;
  replaceCostLines(
    db,
    {
      source: "databricks_usage",
      provider: "databricks",
      billingAccountId: HOST,
      billingPeriod: "2026-11",
    },
    ["2026-11-10"],
    lines,
  );
}

const target = { kind: "service" as const, name: "lake" };
const CFG: NimbusCostDatabricksConfig = { warehouseId: "0123456789abcdef" };
const run = (
  lines: CostLine[],
  provider: string,
  databricks: NimbusCostDatabricksConfig | undefined = CFG,
) =>
  costWhyDatabricksAttribution(db, {
    lines,
    rules: [{ index: 1, match: { provider }, set: { service: "lake" } }],
    target,
    range: RANGE,
    databricks,
  });

describe("cost why: the Databricks block", () => {
  test("no Databricks cost for the target: no block; no config offered: nothing", () => {
    storeUsage();
    expect(run([bill("aws", "EC2")], "aws")).toEqual([]);
    // A defaulted parameter would turn `undefined` into the config, so the input is built here.
    const rules = [{ index: 1, match: { provider: "databricks" }, set: { service: "lake" } }];
    expect(
      costWhyDatabricksAttribution(db, { lines: [bill()], rules, target, range: RANGE }),
    ).toEqual([]);
  });

  test("the provider family and a cloud's Databricks service trigger it", () => {
    storeUsage();
    for (const [provider, service] of [
      ["databricks", "Jobs Compute"],
      ["databricks-inc", "Jobs"],
      ["azure", "Azure Databricks"],
      ["aws", "Databricks (AWS Marketplace)"],
    ] as const) {
      expect(run([bill(provider, service)], provider)[0]).toStartWith(`Databricks DBUs in ${HOST}`);
    }
  });

  test("no warehouse id: one gap; nothing read yet: a gap naming it", () => {
    expect(run([bill()], "databricks", { warehouseId: null })).toEqual([
      "Gap: this Databricks cost is not attributed; set [cost.databricks] warehouse_id to read which dbt model, Airflow task, job, notebook or user used its DBUs",
    ]);
    expect(run([bill()], "databricks")).toEqual([
      "Gap: no Databricks usage read yet for [cost.databricks] warehouse_id 0123456789abcdef",
    ]);
  });

  test("only the host the sync now reads is shown; a read month with no usage says so", () => {
    storeUsage();
    const cursorFor = (host: string) =>
      encodeCostSyncCursor(COST_SYNC_CURSOR_PREFIXES.databricks_usage, {
        gaps: {},
        synced: { [host]: "2026-11" },
        pending: {},
      });
    upsertSchedulerRegistration(db, "databricks_usage", 86_400_000, Date.now(), false);
    // The host changed from HOST to another one; HOST's earlier lines are not shown again.
    setSchedulerCursor(db, "databricks_usage", cursorFor("dbc-2.cloud.databricks.com"));
    expect(run([bill()], "databricks")).toEqual([
      "Gap: dbc-2.cloud.databricks.com: no Databricks usage recorded in last 14 days",
    ]);
    setSchedulerCursor(db, "databricks_usage", cursorFor(HOST));
    expect(run([bill()], "databricks")[0]).toStartWith(`Databricks DBUs in ${HOST}`);
  });

  test("the sync's gaps are shown, the refused-host one included", () => {
    upsertSchedulerRegistration(db, "databricks_usage", 86_400_000, Date.now(), false);
    setSchedulerCursor(
      db,
      "databricks_usage",
      encodeCostSyncCursor(COST_SYNC_CURSOR_PREFIXES.databricks_usage, {
        gaps: { databricks: "the stored Databricks host is not a public Databricks workspace URL" },
        synced: {},
        pending: {},
      }),
    );
    expect(run([bill()], "databricks")).toEqual([
      "Gap: databricks: the stored Databricks host is not a public Databricks workspace URL",
    ]);
  });
});
