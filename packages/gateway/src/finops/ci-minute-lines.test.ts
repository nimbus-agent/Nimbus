import { describe, expect, test } from "bun:test";
import { setOwnValue } from "../util/json-object.ts";
import { priceTimedLines, type TimedLine, zonedDay } from "./ci-minute-lines.ts";
import type { CostLine } from "./cost-line.ts";
import { COST_RATE_KEY_TAG, type CostRates } from "./cost-rate-price.ts";

function line(chargeDay: string, rateKey?: string): CostLine {
  const tags: Record<string, string> = {};
  if (rateKey !== undefined) setOwnValue(tags, COST_RATE_KEY_TAG, rateKey);
  return {
    source: "s",
    provider: "p",
    billingAccountId: "a",
    billingPeriod: chargeDay.slice(0, 7),
    chargeDay,
    subAccountId: "r",
    subAccountName: "r",
    serviceName: "ci",
    serviceCategory: null,
    regionId: null,
    resourceId: null,
    resourceName: null,
    skuId: "k",
    chargeCategory: "usage",
    billedCost: 0,
    effectiveCost: null,
    currency: "USD",
    tags,
    repo: null,
    workflow: null,
    model: null,
    importId: "i",
    consumedQuantity: 0,
    consumedUnit: "minute",
    priced: false,
  };
}

const rates: CostRates = { currency: "USD", ratePerMinute: 2, keyedRates: [] };

const money = (l: CostLine) => [
  l.chargeDay,
  l.consumedQuantity,
  l.billedCost,
  l.effectiveCost,
  l.priced,
];

describe("zonedDay", () => {
  test("reads the UTC day, crossing midnight by the zone", () => {
    expect(zonedDay("2026-03-01T00:30:00+02:00")).toBe("2026-02-28");
    expect(zonedDay("2026-03-01T23:30:00Z")).toBe("2026-03-01");
  });

  test("refuses a time with no zone, a bare date, an impossible date and a non-string", () => {
    for (const v of ["2026-03-01T10:00:00", "2026-03-01", "2026-13-40T10:00:00Z", 5, null]) {
      expect(zonedDay(v)).toBeNull();
    }
  });
});

describe("priceTimedLines", () => {
  test("sums a day's durations before converting and prices the total once", () => {
    const jobs: TimedLine[] = [
      { line: line("2026-03-01"), duration: 30 },
      { line: line("2026-03-01"), duration: 60 },
      { line: line("2026-03-02"), duration: 60 },
    ];
    const out = priceTimedLines(jobs, 60, rates);
    expect(out.map(money)).toEqual([
      ["2026-03-01", 1.5, 3, 3, true],
      ["2026-03-02", 1, 2, 2, true],
    ]);
  });

  test("prices each rate key at its own rate, an unlisted one at the default", () => {
    const keyed: CostRates = { ...rates, keyedRates: [["runner:big", 10]] };
    const jobs: TimedLine[] = [
      { line: line("2026-03-01", "runner:big"), duration: 60 },
      { line: line("2026-03-01", "runner:small"), duration: 60 },
      { line: line("2026-03-01", "runner:big"), duration: 60 },
    ];
    expect(priceTimedLines(jobs, 60, keyed).map(money)).toEqual([
      ["2026-03-01", 2, 20, 20, true],
      ["2026-03-01", 1, 2, 2, true],
    ]);
  });

  test("leaves a cloud agent's minutes, and every line with no rate, unpriced", () => {
    const cloud = [{ line: line("2026-03-01", "cloud:agent-1"), duration: 120 }];
    expect(priceTimedLines(cloud, 60, rates).map(money)).toEqual([
      ["2026-03-01", 2, 0, null, false],
    ]);
    const noRate: CostRates = { ...rates, ratePerMinute: null };
    const plain = [{ line: line("2026-03-01"), duration: 60 }];
    expect(priceTimedLines(plain, 60, noRate).map(money)).toEqual([
      ["2026-03-01", 1, 0, null, false],
    ]);
  });

  test("no jobs make no lines", () => {
    expect(priceTimedLines([], 60, rates)).toEqual([]);
  });
});
