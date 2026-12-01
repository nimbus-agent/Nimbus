import { describe, expect, test } from "bun:test";

import { snowflakeAttribution, snowflakeAttributionText } from "./snowflake-attribution.ts";
import { type SfUsageRow, snowflakeUsageLines } from "./snowflake-usage-lines.ts";

const rows: SfUsageRow[] = [
  {
    charge_day: "2026-11-03",
    warehouse: "ETL_WH",
    attribution: "dbt:model.shop.orders",
    attribution_kind: "dbt",
    credits: "6",
  },
  {
    charge_day: "2026-11-03",
    warehouse: "ETL_WH",
    attribution: "tag:nightly",
    attribution_kind: "tag",
    credits: "1",
  },
  {
    charge_day: "2026-11-03",
    warehouse: "BI_WH",
    attribution: "user:ANA",
    attribution_kind: "user",
    credits: "2",
  },
  {
    charge_day: "2026-11-03",
    warehouse: "BI_WH",
    attribution: "warehouse-idle:BI_WH",
    attribution_kind: "idle",
    credits: "1",
  },
];
const lines = snowflakeUsageLines(rows, "xy12345", "2026-11").lines;

describe("snowflakeAttribution", () => {
  test("shares by tier: dbt, Airflow or a tag; only a user; unattributed or idle", () => {
    const a = snowflakeAttribution(lines, null);
    expect(a.credits).toBe(10);
    expect(a.shares).toEqual({ pipeline: 0.7, userOnly: 0.2, unattributed: 0.1 });
    expect(a.usd).toBeNull();
    expect(a.top.map((t) => t.label)).toEqual([
      "dbt:model.shop.orders",
      "user:ANA",
      // A 1-credit tie: label order, "(" before "t".
      "(warehouse idle: BI_WH)",
      "tag:nightly",
    ]);
  });

  test("with no credit price the text shows credits and no money", () => {
    const text = snowflakeAttributionText(snowflakeAttribution(lines, null), "xy12345", [
      "BI_WH",
      "ETL_WH",
    ]);
    expect(text[0]).toBe(
      "Snowflake credits in account xy12345, warehouses BI_WH, ETL_WH (credits only; set [cost.snowflake] credit_price_usd to estimate money):",
    );
    expect(text.join("\n")).not.toContain("$");
    expect(text).toContain(
      "  10 credits: 70% to dbt, Airflow or a query tag, 20% only to a user, 10% unattributed or warehouse idle",
    );
    expect(text).toContain("  (warehouse idle: BI_WH): 1 credits");
  });

  test("with a credit price the estimate is named and never added to the totals", () => {
    const text = snowflakeAttributionText(snowflakeAttribution(lines, 3), "xy12345", ["ETL_WH"]);
    expect(text[0]).toBe(
      "Snowflake credits in account xy12345, warehouses ETL_WH (estimated at $3/credit, not added to the totals):",
    );
    expect(text).toContain("  dbt:model.shop.orders: 6 credits, about $18.00");
  });

  test("no usage reads as no credits", () => {
    const a = snowflakeAttribution([], 3);
    expect(a.shares).toBeNull();
    expect(snowflakeAttributionText(a, "x", [])[1]).toBe("  no credits used");
  });
});
