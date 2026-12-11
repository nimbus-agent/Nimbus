import { describe, expect, test } from "bun:test";

import {
  type SfUsageRow,
  SNOWFLAKE_USAGE_SOURCE,
  snowflakeUsageLines,
} from "./snowflake-usage-lines.ts";

const row = (over: Partial<SfUsageRow> = {}): SfUsageRow => ({
  charge_day: "2026-11-03",
  warehouse: "ETL_WH",
  attribution: "model.shop.orders",
  attribution_kind: "dbt",
  credits: "1.25",
  ...over,
});

describe("snowflakeUsageLines", () => {
  test("a dbt row is a quantity-only credits line keyed by account and warehouse", () => {
    const { lines, skipped } = snowflakeUsageLines([row()], "xy12345", "2026-11");
    expect(skipped).toBe(0);
    expect(lines[0]).toMatchObject({
      source: SNOWFLAKE_USAGE_SOURCE,
      provider: "snowflake",
      billingAccountId: "xy12345",
      billingPeriod: "2026-11",
      chargeDay: "2026-11-03",
      subAccountId: "ETL_WH",
      serviceName: "Snowflake",
      billedCost: 0,
      priced: false,
      consumedQuantity: 1.25,
      consumedUnit: "credits",
      tags: { attribution: "model.shop.orders", attribution_kind: "dbt", pricing: "credits" },
      importId: "snowflake_usage:xy12345:2026-11",
    });
  });

  test.each(["dbt", "airflow", "tag", "user", "none", "idle"])("kind %s is read", (kind) => {
    expect(snowflakeUsageLines([row({ attribution_kind: kind })], "a", "2026-11").skipped).toBe(0);
  });

  test("an idle row and scientific-notation credits", () => {
    const { lines } = snowflakeUsageLines(
      [row({ attribution: "warehouse-idle:ETL_WH", attribution_kind: "idle", credits: "2.5E-3" })],
      "a",
      "2026-11",
    );
    expect(lines[0]?.consumedQuantity).toBeCloseTo(0.0025, 10);
    expect(lines[0]?.tags).toMatchObject({ attribution_kind: "idle" });
  });

  test.each([
    ["a day outside the month", { charge_day: "2026-10-31" }],
    ["a day that is not a date", { charge_day: "3 Nov" }],
    ["an unknown kind", { attribution_kind: "dbt_run" }],
    ["no attribution", { attribution: null }],
    ["no warehouse", { warehouse: null }],
    ["negative credits", { credits: "-1" }],
    ["credits that are not a number", { credits: "abc" }],
    ["infinite credits", { credits: "1e999" }],
    ["no credits", { credits: null }],
  ])("skips %s", (_name, over) => {
    expect(snowflakeUsageLines([row(over)], "a", "2026-11")).toEqual({ lines: [], skipped: 1 });
  });
});
