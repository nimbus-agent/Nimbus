import { describe, expect, test } from "bun:test";

import { BIGQUERY_JOBS_SOURCE, type BqJobsRow, bigqueryJobsLines } from "./bigquery-jobs-lines.ts";

const TIB = 2 ** 40;

const row = (over: Partial<BqJobsRow> = {}): BqJobsRow => ({
  charge_day: "2026-11-03",
  attribution: "dbt:model.shop.orders",
  attribution_kind: "dbt",
  pricing: "on_demand",
  bytes_billed: String(2 * TIB),
  slot_ms: "7200000",
  ...over,
});

describe("bigqueryJobsLines", () => {
  test("one on-demand row is one unpriced line of TiB billed, tagged with its attribution", () => {
    const r = bigqueryJobsLines([row()], "analytics-prod", "2026-11");
    expect(r.skipped).toBe(0);
    expect(r.lines).toEqual([
      {
        source: BIGQUERY_JOBS_SOURCE,
        provider: "gcp",
        billingAccountId: "analytics-prod",
        billingPeriod: "2026-11",
        chargeDay: "2026-11-03",
        subAccountId: "analytics-prod",
        subAccountName: null,
        serviceName: "BigQuery",
        serviceCategory: null,
        regionId: null,
        resourceId: null,
        resourceName: null,
        skuId: null,
        chargeCategory: "usage",
        billedCost: 0,
        effectiveCost: null,
        currency: "USD",
        tags: {
          attribution: "dbt:model.shop.orders",
          attribution_kind: "dbt",
          pricing: "on_demand",
        },
        repo: null,
        workflow: null,
        model: null,
        importId: "bigquery_jobs:analytics-prod:2026-11",
        consumedQuantity: 2,
        consumedUnit: "TiB",
        priced: false,
      },
    ]);
  });

  test("a reservation row is slot-hours, never TiB", () => {
    const r = bigqueryJobsLines(
      [row({ pricing: "reservation", bytes_billed: "0", slot_ms: String(3 * 3_600_000) })],
      "p-project",
      "2026-11",
    );
    expect(r.lines[0]).toMatchObject({ consumedQuantity: 3, consumedUnit: "slot_hours" });
  });

  test("an unattributed row keeps an empty attribution", () => {
    const r = bigqueryJobsLines(
      [row({ attribution: "", attribution_kind: "none" })],
      "p-project",
      "2026-11",
    );
    expect(r.lines[0]?.tags).toEqual({
      attribution: "",
      attribution_kind: "none",
      pricing: "on_demand",
    });
  });

  test("a row it cannot read is skipped and counted, never guessed", () => {
    const r = bigqueryJobsLines(
      [
        row({ attribution_kind: "notebook" }),
        row({ pricing: "flex" }),
        row({ bytes_billed: "lots" }),
        row({ charge_day: "2026-12-01" }),
        row({ charge_day: null }),
        row({ attribution: null }),
        row(),
      ],
      "p-project",
      "2026-11",
    );
    expect(r.skipped).toBe(6);
    expect(r.lines).toHaveLength(1);
  });
});
