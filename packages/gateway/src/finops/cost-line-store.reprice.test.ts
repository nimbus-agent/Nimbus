import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import type { CostLine, CostLineKey } from "./cost-line.ts";
import {
  readCostLineCurrencies,
  readCostLines,
  replaceCostLines,
  repriceCostLines,
} from "./cost-line-store.ts";
import { COST_RATE_KEY_TAG } from "./cost-rate-price.ts";

const KEY: CostLineKey = {
  source: "jenkins_billing",
  provider: "jenkins",
  billingAccountId: "ci",
  billingPeriod: "2026-11",
};
const DAY = "2026-11-02";

function line(over: Partial<CostLine> = {}): CostLine {
  return {
    ...KEY,
    chargeDay: DAY,
    subAccountId: null,
    subAccountName: null,
    serviceName: "Jenkins",
    serviceCategory: null,
    regionId: null,
    resourceId: null,
    resourceName: null,
    skuId: null,
    chargeCategory: "usage",
    billedCost: 0,
    effectiveCost: null,
    currency: "USD",
    tags: { [COST_RATE_KEY_TAG]: "default" },
    repo: null,
    workflow: null,
    model: null,
    importId: "imp",
    consumedQuantity: 10,
    consumedUnit: "minute",
    priced: false,
    ...over,
  };
}

let db: Database;
beforeEach(() => {
  db = openMigratedMemoryDb();
});
afterEach(() => db.close());

const store = (lines: CostLine[]) => replaceCostLines(db, KEY, [DAY], lines);
const stored = () => readCostLines(db, { fromDay: DAY, toDay: DAY });
const rates = (ratePerMinute: number | null, currency = "EUR") => ({
  ratePerMinute,
  currency,
  keyedRates: [],
});

describe("repriceCostLines", () => {
  test("merges lines whose only difference was the currency they were priced in", () => {
    store([
      line({ currency: "USD", billedCost: 1, effectiveCost: 1, consumedQuantity: 1, priced: true }),
      line({ currency: "GBP", billedCost: 2, effectiveCost: 2, consumedQuantity: 2, priced: true }),
    ]);
    expect(repriceCostLines(db, KEY.source, rates(2))).toEqual({ repriced: 2, skipped: 0 });
    expect(stored()).toMatchObject([
      { currency: "EUR", billedCost: 6, effectiveCost: 6, consumedQuantity: 3 },
    ]);
  });

  test("merged unpriced lines keep no effective cost", () => {
    store([line({ currency: "USD" }), line({ currency: "GBP" })]);
    repriceCostLines(db, KEY.source, rates(null));
    expect(stored()).toMatchObject([{ billedCost: 0, effectiveCost: null, priced: false }]);
  });

  test("leaves a line with no rate key or no quantity as stored", () => {
    store([line({ tags: {} }), line({ serviceName: "Other", consumedQuantity: null })]);
    expect(repriceCostLines(db, KEY.source, rates(2))).toEqual({ repriced: 0, skipped: 2 });
    expect(stored().map((l) => l.currency)).toEqual(["USD", "USD"]);
  });
});

describe("stored values read back", () => {
  test("unreadable tags read as none, and only string values are kept", () => {
    store([line()]);
    for (const tags of ["not json", "[1]", "null"]) {
      db.run("UPDATE cost_line SET tags_json = ?", [tags]);
      expect(stored()[0]).toMatchObject({ tags: {} });
    }
    db.run(`UPDATE cost_line SET tags_json = '{"a":"b","n":1}'`);
    expect(stored()[0]?.tags).toEqual({ a: "b" });
  });

  test("lists the currencies in use, leaving out the excluded sources", () => {
    store([line({ currency: "GBP" }), line({ currency: "USD" })]);
    expect(readCostLineCurrencies(db)).toEqual(["GBP", "USD"]);
    expect(readCostLineCurrencies(db, new Set([KEY.source]))).toEqual([]);
  });
});
