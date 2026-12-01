import { describe, expect, test } from "bun:test";

import {
  CostSnowflakeConfigError,
  DEFAULT_COST_SNOWFLAKE_CONFIG,
  readCostSnowflakeTable,
} from "./cost-snowflake-toml.ts";
import { resolveCostConfig } from "./cost-toml.ts";
import { mergeLayerDocs, parseLayerDoc } from "./layered-merge.ts";

const load = (text: string) =>
  resolveCostConfig(
    mergeLayerDocs([parseLayerDoc({ kind: "base", id: "base", path: "/x/0" }, text)]).sections,
  );

describe("[cost.snowflake]", () => {
  test("defaults: nothing is read until a warehouse is set; no role; no credit price", () => {
    expect(DEFAULT_COST_SNOWFLAKE_CONFIG).toEqual({
      warehouse: null,
      role: null,
      creditPriceUsd: null,
    });
    expect(readCostSnowflakeTable({})).toEqual(DEFAULT_COST_SNOWFLAKE_CONFIG);
  });

  test("reads a warehouse, a role and a credit price", () => {
    expect(
      readCostSnowflakeTable({ warehouse: "COST_WH", role: "cost_reader", credit_price_usd: 3 }),
    ).toEqual({ warehouse: "COST_WH", role: "cost_reader", creditPriceUsd: 3 });
  });

  test.each([
    ["an unknown key", { warehouses: "X" }],
    ["a quoted-identifier warehouse", { warehouse: 'X"; DROP' }],
    ["an empty warehouse", { warehouse: "" }],
    ["a warehouse that starts with a digit", { warehouse: "1WH" }],
    ["a role with a space", { role: "a b" }],
    ["a zero credit price", { credit_price_usd: 0 }],
    ["a credit price above 100", { credit_price_usd: 101 }],
    ["a string credit price", { credit_price_usd: "3" }],
  ])("refuses %s", (_name, table) => {
    expect(() => readCostSnowflakeTable(table)).toThrow(CostSnowflakeConfigError);
  });

  test("the cost loader reads the section, and a bad value refuses the whole cost config", () => {
    const ok = load('[cost.snowflake]\nwarehouse = "COST_WH"\n');
    expect(ok.error).toBeNull();
    expect(ok.snowflake.warehouse).toBe("COST_WH");
    const bad = load("[cost.snowflake]\ncredit_price_usd = 0\n");
    expect(bad.error).toContain("[cost.snowflake].credit_price_usd");
    expect(bad.snowflake).toEqual(DEFAULT_COST_SNOWFLAKE_CONFIG);
  });
});
