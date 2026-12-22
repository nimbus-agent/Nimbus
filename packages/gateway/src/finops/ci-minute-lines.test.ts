import { describe, expect, test } from "bun:test";
import { priceTimedLines, type TimedLine, zonedDay } from "./ci-minute-lines.ts";
import { type CostLine, setTag } from "./cost-line.ts";
import { COST_RATE_KEY_TAG, type CostRates } from "./cost-rate-price.ts";

function line(chargeDay: string, rateKey?: string): CostLine {
  const tags: Record<string, string> = {};
  if (rateKey !== undefined) setTag(tags, COST_RATE_KEY_TAG, rateKey);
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
    expect(out.map((l) => [l.chargeDay, l.consumedQuantity])).toEqual([
      ["2026-03-01", 1.5],
      ["2026-03-02", 1],
    ]);
  });

  test("no jobs make no lines", () => {
    expect(priceTimedLines([], 60, rates)).toEqual([]);
  });
});
