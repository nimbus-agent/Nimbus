import { describe, expect, test } from "bun:test";

import { bigqueryJobsLines } from "./bigquery-jobs-lines.ts";
import { attributionText, warehouseAttribution } from "./warehouse-attribution.ts";

const TIB = 2 ** 40;

const jobs = (
  rows: [string, string, "on_demand" | "reservation", number][],
  project = "analytics-prod",
) =>
  bigqueryJobsLines(
    rows.map(([attribution, attribution_kind, pricing, n]) => ({
      charge_day: "2026-11-05",
      attribution,
      attribution_kind,
      pricing,
      bytes_billed: pricing === "on_demand" ? String(n * TIB) : "0",
      slot_ms: pricing === "reservation" ? String(n * 3_600_000) : "0",
    })),
    project,
    "2026-11",
  ).lines;

describe("warehouseAttribution", () => {
  test("shares of on-demand TiB by tier, an estimate at the price, and the top keys with unattributed named", () => {
    const a = warehouseAttribution(
      jobs([
        ["dbt:model.shop.orders", "dbt", "on_demand", 4],
        ["airflow:etl/load", "airflow", "on_demand", 2],
        ["dbt-run:abc", "dbt_run", "on_demand", 1],
        ["user:ana@example.test", "user", "on_demand", 2],
        ["", "none", "on_demand", 1],
      ]),
      6.25,
    );
    expect(a.onDemand).toEqual({
      tib: 10,
      usd: 62.5,
      shares: { pipeline: 0.7, userOnly: 0.2, unattributed: 0.1 },
    });
    expect(a.top.map((t) => [t.key, t.tib, t.usd])).toEqual([
      ["dbt:model.shop.orders", 4, 25],
      ["airflow:etl/load", 2, 12.5],
      ["user:ana@example.test", 2, 12.5],
      ["(no user)", 1, 6.25],
      ["dbt-run:abc", 1, 6.25],
    ]);
  });

  test("no on-demand bytes: no percentages, never NaN", () => {
    const a = warehouseAttribution(jobs([["user:a@example.test", "user", "reservation", 3]]), 6.25);
    expect(a.onDemand).toEqual({ tib: 0, usd: 0, shares: null });
    expect(attributionText(a, ["analytics-prod"]).join("\n")).toContain(
      "no on-demand bytes billed",
    );
  });

  test("reservation slot time is shared by tier and never priced", () => {
    const a = warehouseAttribution(
      jobs([
        ["dbt:m", "dbt", "reservation", 3],
        ["user:u@example.test", "user", "reservation", 1],
      ]),
      6.25,
    );
    expect(a.reservation).toEqual({
      slotHours: 4,
      shares: { pipeline: 0.75, userOnly: 0.25, unattributed: 0 },
    });
    expect(a.top.every((t) => t.usd === 0 || t.pricing === "on_demand")).toBe(true);
  });

  test("the text says it is an estimate beside the totals, and names unattributed", () => {
    const a = warehouseAttribution(
      jobs([
        ["dbt:m", "dbt", "on_demand", 3],
        ["", "none", "on_demand", 1],
      ]),
      6.25,
    );
    const text = attributionText(a, ["analytics-prod"]).join("\n");
    expect(text).toContain(
      "BigQuery queries in analytics-prod (estimated at $6.25/TiB on demand, not added to the totals):",
    );
    expect(text).toContain("75% to dbt or Airflow, 0% only to a user, 25% unattributed");
    expect(text).toContain("(no user)");
  });

  test("the largest keys by their real size (small keys are never ordered by name); shares sum to 100", () => {
    const GIB = 1 / 1024;
    const a = warehouseAttribution(
      jobs([
        ["user:aa@example.test", "user", "on_demand", GIB],
        ["user:bb@example.test", "user", "on_demand", 2 * GIB],
        ["user:cc@example.test", "user", "on_demand", 3 * GIB],
      ]),
      6.25,
    );
    expect(a.top.map((t) => t.key)).toEqual([
      "user:cc@example.test",
      "user:bb@example.test",
      "user:aa@example.test",
    ]);
    const three = warehouseAttribution(
      jobs([
        ["dbt:m", "dbt", "on_demand", 1],
        ["user:u@example.test", "user", "on_demand", 1],
        ["", "none", "on_demand", 1],
      ]),
      6.25,
    );
    const s = three.onDemand.shares;
    expect(
      s === null
        ? 0
        : Math.round(s.pipeline * 100) +
            Math.round(s.userOnly * 100) +
            Math.round(s.unattributed * 100),
    ).toBe(100);
    expect(attributionText(a, ["p-project"]).join(String.fromCharCode(10))).toContain("6 GiB");
  });
});
