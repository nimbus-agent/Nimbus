import { describe, expect, test } from "bun:test";

import { databricksAttribution, databricksAttributionText } from "./databricks-attribution.ts";
import { type DbxUsageRow, databricksUsageLines } from "./databricks-usage-lines.ts";

const r = (
  attribution: string,
  kind: string,
  dbus: string,
  listUsd: string | null,
  ws = "123",
): DbxUsageRow => ({
  usage_date: "2026-11-03",
  workspace_id: ws,
  attribution,
  attribution_kind: kind,
  sku: "JOBS",
  dbus,
  list_usd: listUsd,
});
const lines = (rows: DbxUsageRow[]) =>
  databricksUsageLines(rows, "dbc-1.cloud.databricks.com", "2026-11").lines;

describe("databricksAttribution", () => {
  test("shares by tier: dbt, Airflow, job or notebook; only a user; a warehouse or nothing", () => {
    const a = databricksAttribution(
      lines([
        r("dbt:model.a", "dbt", "4", "1.00"),
        r("job:42", "job", "2", "0.50"),
        r("user:ana", "user", "3", "0.75"),
        r("warehouse:abc", "warehouse", "1", "0.25"),
      ]),
    );
    expect(a.dbus).toBe(10);
    expect(a.shares).toEqual({ pipeline: 0.6, userOnly: 0.3, unattributed: 0.1 });
    expect(a.usd).toBe(2.5);
    expect(a.unpricedDbus).toBe(0);
  });

  test("unpriced DBUs are named; a key mixing priced and unpriced DBUs says what its estimate covers", () => {
    const text = databricksAttributionText(
      databricksAttribution(
        lines([r("job:42", "job", "2", "0.50"), r("job:42", "job", "1", null)]),
      ),
      "dbc-1.cloud.databricks.com",
      ["123"],
    );
    expect(text[0]).toBe(
      "Databricks DBUs in dbc-1.cloud.databricks.com, workspaces 123 (estimated at list price, not added to the totals):",
    );
    expect(text).toContain("  1 DBUs had no list price and are not in the estimate");
    expect(text).toContain("  job:42: 3 DBUs, about $0.50 for 2 of them");
  });

  test("nothing priced: no money at all, never $0.00; account-level charges carry no workspace", () => {
    const text = databricksAttributionText(
      databricksAttribution(lines([r("", "none", "5", null, "")])),
      "dbc-1.cloud.databricks.com",
      [],
    );
    expect(text[0]).toBe(
      "Databricks DBUs in dbc-1.cloud.databricks.com (no list price found; DBUs only):",
    );
    expect(text.join("\n")).not.toContain("$");
    expect(text).toContain("  (no user): 5 DBUs");
  });

  test("no usage reads as no DBUs", () => {
    expect(databricksAttributionText(databricksAttribution([]), "h", [])[1]).toBe("  no DBUs used");
  });
});
