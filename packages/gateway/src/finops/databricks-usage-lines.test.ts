import { describe, expect, test } from "bun:test";

import {
  DATABRICKS_USAGE_SOURCE,
  type DbxUsageRow,
  databricksUsageLines,
} from "./databricks-usage-lines.ts";

const row = (over: Partial<DbxUsageRow> = {}): DbxUsageRow => ({
  usage_date: "2026-11-03",
  workspace_id: "1234567890",
  attribution: "job:42",
  attribution_kind: "job",
  sku: "PREMIUM_JOBS_COMPUTE",
  dbus: "2.5",
  list_usd: "0.375",
  ...over,
});

describe("databricksUsageLines", () => {
  test("a priced job row is a quantity-only DBU line keyed by host and workspace", () => {
    const { lines, skipped } = databricksUsageLines(
      [row()],
      "dbc-1.cloud.databricks.com",
      "2026-11",
    );
    expect(skipped).toBe(0);
    expect(lines[0]).toMatchObject({
      source: DATABRICKS_USAGE_SOURCE,
      provider: "databricks",
      billingAccountId: "dbc-1.cloud.databricks.com",
      subAccountId: "1234567890",
      serviceName: "Databricks",
      skuId: "PREMIUM_JOBS_COMPUTE",
      billedCost: 0,
      priced: false,
      consumedQuantity: 2.5,
      consumedUnit: "DBU",
      tags: {
        attribution: "job:42",
        attribution_kind: "job",
        sku: "PREMIUM_JOBS_COMPUTE",
        list_usd: "0.375",
      },
      importId: "databricks_usage:dbc-1.cloud.databricks.com:2026-11",
    });
  });

  test("an unpriced line has no list_usd tag; an account-level charge has an empty workspace", () => {
    const { lines } = databricksUsageLines(
      [row({ list_usd: null, workspace_id: "" })],
      "h",
      "2026-11",
    );
    expect(lines[0]?.tags).not.toHaveProperty("list_usd");
    expect(lines[0]?.subAccountId).toBe("");
  });

  test.each(["dbt", "airflow", "job", "notebook", "warehouse", "user", "none"])(
    "kind %s is read",
    (kind) => {
      expect(databricksUsageLines([row({ attribution_kind: kind })], "h", "2026-11").skipped).toBe(
        0,
      );
    },
  );

  test.each([
    ["a day outside the month", { usage_date: "2026-10-31" }],
    ["an unknown kind", { attribution_kind: "cluster" }],
    ["no attribution", { attribution: null }],
    ["no workspace column value", { workspace_id: null }],
    ["zero DBUs", { dbus: "0" }],
    ["negative DBUs", { dbus: "-1" }],
    ["DBUs that are not a number", { dbus: "x" }],
    ["a price that is not a decimal", { list_usd: "1e" }],
    ["a negative price", { list_usd: "-0.1" }],
    ["no sku", { sku: null }],
  ])("skips %s", (_name, over) => {
    expect(databricksUsageLines([row(over)], "h", "2026-11")).toEqual({ lines: [], skipped: 1 });
  });
});
