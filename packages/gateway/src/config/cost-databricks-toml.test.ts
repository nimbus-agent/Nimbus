import { describe, expect, test } from "bun:test";

import {
  CostDatabricksConfigError,
  DEFAULT_COST_DATABRICKS_CONFIG,
  readCostDatabricksTable,
} from "./cost-databricks-toml.ts";
import { resolveCostConfig } from "./cost-toml.ts";
import { mergeLayerDocs, parseLayerDoc } from "./layered-merge.ts";

const load = (text: string) =>
  resolveCostConfig(
    mergeLayerDocs([parseLayerDoc({ kind: "base", id: "base", path: "/x/0" }, text)]).sections,
  );

describe("[cost.databricks]", () => {
  test("defaults: nothing is read until a warehouse id is set", () => {
    expect(DEFAULT_COST_DATABRICKS_CONFIG).toEqual({ warehouseId: null });
    expect(readCostDatabricksTable({ warehouse_id: "0123456789abcdef" })).toEqual({
      warehouseId: "0123456789abcdef",
    });
  });

  test.each([
    ["an unknown key", { warehouse: "x" }],
    ["a short id", { warehouse_id: "0123" }],
    ["uppercase hex", { warehouse_id: "0123456789ABCDEF" }],
    ["a path in the id", { warehouse_id: "../../0123456789" }],
    ["a number", { warehouse_id: 1 }],
  ])("refuses %s", (_name, table) => {
    expect(() => readCostDatabricksTable(table)).toThrow(CostDatabricksConfigError);
  });

  test("the cost loader reads the section, and a bad value refuses the whole cost config", () => {
    expect(
      load('[cost.databricks]\nwarehouse_id = "0123456789abcdef"\n').databricks.warehouseId,
    ).toBe("0123456789abcdef");
    const bad = load('[cost.databricks]\nwarehouse_id = "x"\n');
    expect(bad.error).toContain("[cost.databricks].warehouse_id");
    expect(bad.databricks).toEqual(DEFAULT_COST_DATABRICKS_CONFIG);
  });
});
