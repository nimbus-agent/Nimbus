import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  DEFAULT_COST_SNOWFLAKE_CONFIG,
  type NimbusCostSnowflakeConfig,
} from "../config/cost-snowflake-toml.ts";
import type { CostLine } from "../finops/cost-line.ts";
import { replaceCostLines } from "../finops/cost-line-store.ts";
import { COST_SYNC_CURSOR_PREFIXES, encodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import { snowflakeUsageLines } from "../finops/snowflake-usage-lines.ts";
import { LocalIndex } from "../index/local-index.ts";
import { setSchedulerCursor, upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { costWhySnowflakeAttribution } from "./cost-why-attribution-snowflake.ts";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => db.close());

const RANGE = { fromDay: "2026-11-07", toDay: "2026-11-20", label: "last 14 days" };

/** A Snowflake charge from a FOCUS import (its provider name already resolved to `snowflake`). */
function bill(provider = "snowflake", day = "2026-11-10"): CostLine {
  return {
    source: "focus",
    provider,
    billingAccountId: "org",
    billingPeriod: "2026-11",
    chargeDay: day,
    subAccountId: "XY12345",
    subAccountName: null,
    serviceName: "Warehouse",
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

function storeUsage(account: string, rows: [string, string, string, string][]): void {
  const lines = snowflakeUsageLines(
    rows.map(([warehouse, attribution, attribution_kind, credits]) => ({
      charge_day: "2026-11-10",
      warehouse,
      attribution,
      attribution_kind,
      credits,
    })),
    account,
    "2026-11",
  ).lines;
  replaceCostLines(
    db,
    {
      source: "snowflake_usage",
      provider: "snowflake",
      billingAccountId: account,
      billingPeriod: "2026-11",
    },
    ["2026-11-10"],
    lines,
  );
}

const RULES = [{ index: 1, match: { provider: "snowflake" }, set: { service: "warehouse" } }];
const target = { kind: "service" as const, name: "warehouse" };
const CFG: NimbusCostSnowflakeConfig = { warehouse: "COST_WH", role: null, creditPriceUsd: null };
const run = (lines: CostLine[], snowflake: NimbusCostSnowflakeConfig | undefined = CFG) =>
  costWhySnowflakeAttribution(db, { lines, rules: RULES, target, range: RANGE, snowflake });

describe("cost why: the Snowflake block", () => {
  test("no Snowflake cost for the target: no block (and a missing config adds nothing)", () => {
    storeUsage("xy12345", [["ETL_WH", "dbt:m", "dbt", "3"]]);
    expect(run([bill("aws")])).toEqual([]);
    expect(run([], undefined)).toEqual([]);
  });

  test("a FOCUS provider id of the Snowflake family (snowflake-inc, snowflake-computing-inc) triggers the block", () => {
    for (const provider of ["snowflake-inc", "snowflake-computing-inc", "Snowflake"]) {
      const rules = [{ index: 1, match: { provider }, set: { service: "warehouse" } }];
      const out = costWhySnowflakeAttribution(db, {
        lines: [bill(provider)],
        rules,
        target,
        range: RANGE,
        snowflake: DEFAULT_COST_SNOWFLAKE_CONFIG,
      });
      expect(out).toHaveLength(1);
    }
    const other = [{ index: 1, match: { provider: "snowflakes" }, set: { service: "warehouse" } }];
    expect(
      costWhySnowflakeAttribution(db, {
        lines: [bill("snowflakes")],
        rules: other,
        target,
        range: RANGE,
        snowflake: DEFAULT_COST_SNOWFLAKE_CONFIG,
      }),
    ).toEqual([]);
  });

  test("Snowflake cost with no [cost.snowflake] warehouse: one gap line", () => {
    expect(run([bill()], DEFAULT_COST_SNOWFLAKE_CONFIG)).toEqual([
      "Gap: this Snowflake cost is not attributed; set [cost.snowflake] warehouse and run nimbus connector auth snowflake to read which dbt model, Airflow task, query tag or user used its credits",
    ]);
  });

  test("Snowflake cost with usage read: the account's block, its warehouses named, idle shown", () => {
    storeUsage("xy12345", [
      ["ETL_WH", "dbt:model.shop.orders", "dbt", "3"],
      ["BI_WH", "warehouse-idle:BI_WH", "idle", "1"],
    ]);
    const out = run([bill()]);
    expect(out[0]).toBe(
      "Snowflake credits in account xy12345, warehouses BI_WH, ETL_WH (credits only; set [cost.snowflake] credit_price_usd to estimate money):",
    );
    expect(out).toContain("  (warehouse idle: BI_WH): 1 credits");
  });

  test("usage outside the range is not read; nothing read yet names the warehouse", () => {
    expect(run([bill()])).toEqual([
      "Gap: no Snowflake usage read yet for [cost.snowflake] warehouse COST_WH",
    ]);
  });

  test("the sync's own gap for the account is shown", () => {
    upsertSchedulerRegistration(db, "snowflake_usage", 86_400_000, Date.now(), false);
    setSchedulerCursor(
      db,
      "snowflake_usage",
      encodeCostSyncCursor(COST_SYNC_CURSOR_PREFIXES.snowflake_usage, {
        gaps: { xy12345: "Snowflake refused the usage read" },
        synced: {},
        pending: {},
      }),
    );
    expect(run([bill()])).toEqual(["Gap: xy12345: Snowflake refused the usage read"]);
  });
});
