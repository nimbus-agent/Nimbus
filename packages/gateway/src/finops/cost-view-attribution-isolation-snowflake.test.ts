// Phase 8 S4b: Snowflake usage lines (`snowflake_usage`, quantity-only credits) never reach a cost view, as S4a's
// BigQuery jobs lines never do: the view input with them stored equals the view input without them, and a non-USD
// billing account gains no USD currency from them.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { LocalIndex } from "../index/local-index.ts";
import type { CostLine } from "./cost-line.ts";
import { replaceCostLines } from "./cost-line-store.ts";
import { gatherCostViewInput } from "./cost-view-input.ts";
import { SNOWFLAKE_USAGE_SOURCE, snowflakeUsageLines } from "./snowflake-usage-lines.ts";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => db.close());

const NOW = Date.UTC(2026, 10, 20, 9);
const RANGE = { fromDay: "2026-11-01", toDay: "2026-11-30", label: "November 2026" };
const cfg = { rules: [], authoritative: {}, error: null };

function billing(day: string, cost: number): CostLine {
  return {
    source: "focus",
    provider: "snowflake",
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
    billedCost: cost,
    effectiveCost: cost,
    currency: "EUR",
    tags: {},
    repo: null,
    workflow: null,
    model: null,
    importId: "focus:1",
  };
}

function store(lines: readonly CostLine[]): void {
  const first = lines[0];
  if (first === undefined) return;
  replaceCostLines(
    db,
    {
      source: first.source,
      provider: first.provider,
      billingAccountId: first.billingAccountId,
      billingPeriod: first.billingPeriod,
    },
    [...new Set(lines.map((l) => l.chargeDay))],
    lines,
  );
}

const usage = (): CostLine[] =>
  snowflakeUsageLines(
    [
      {
        charge_day: "2026-11-05",
        warehouse: "ETL_WH",
        attribution: "dbt:model.shop.orders",
        attribution_kind: "dbt",
        credits: "4",
      },
    ],
    "xy12345",
    "2026-11",
  ).lines as CostLine[];

test("snowflake_usage lines leave every part of the cost view input unchanged", () => {
  store([billing("2026-11-03", 40)]);
  const without = gatherCostViewInput(db, cfg, RANGE, NOW);
  const lines = usage();
  expect(lines[0]?.source).toBe(SNOWFLAKE_USAGE_SOURCE);
  store(lines);
  const withUsage = gatherCostViewInput(db, cfg, RANGE, NOW);
  expect(withUsage.lines).toEqual(without.lines);
  expect(withUsage.lastDays).toEqual(without.lastDays);
  expect(withUsage.knownCurrencies).toEqual(["EUR"]);
  expect(withUsage.excludedSources).toEqual(without.excludedSources);
  expect(withUsage.notes).toEqual(without.notes);
  expect(withUsage.empty).toBe(without.empty);
});

test("only usage lines stored: the views are still empty", () => {
  store(usage());
  const input = gatherCostViewInput(db, cfg, RANGE, NOW);
  expect(input.empty).toBe(true);
  expect(input.lines).toEqual([]);
  expect(input.knownCurrencies).toEqual([]);
});
