import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { LocalIndex } from "../index/local-index.ts";
import { CCF_SOURCE } from "./carbon-lines.ts";
import type { CostLine } from "./cost-line.ts";
import { replaceCostLines } from "./cost-line-store.ts";
import { readCostViewSpendForMonth } from "./cost-spend-read.ts";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => db.close());

const NOW = Date.UTC(2026, 11, 2, 9);
const cfg = { rules: [], authoritative: {}, error: null };

function line(over: Partial<CostLine>): CostLine {
  return {
    source: "aws_billing",
    provider: "aws",
    billingAccountId: "111111111111",
    billingPeriod: "2026-11",
    chargeDay: "2026-11-03",
    subAccountId: "111111111111",
    subAccountName: "prod",
    serviceName: "EC2",
    serviceCategory: null,
    regionId: "us-east-1",
    resourceId: "i-0abc",
    resourceName: null,
    skuId: null,
    chargeCategory: "usage",
    billedCost: 40,
    effectiveCost: 40,
    currency: "USD",
    tags: { team: "core" },
    repo: null,
    workflow: null,
    model: null,
    importId: "x",
    ...over,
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

describe("readCostViewSpendForMonth (Phase 8 S5a-2)", () => {
  test("per (provider, service, currency, day), summed, with nothing but those fields", () => {
    store([
      line({ chargeDay: "2026-11-03", billedCost: 40 }),
      line({ chargeDay: "2026-11-03", resourceId: "i-0def", billedCost: 2 }),
      line({ chargeDay: "2026-11-04", serviceName: "S3", billedCost: 5 }),
    ]);
    const r = readCostViewSpendForMonth(db, cfg, "2026-11", NOW);
    expect(r).toEqual({
      ok: true,
      rows: [
        {
          provider: "aws",
          serviceName: "EC2",
          currency: "USD",
          chargeDay: "2026-11-03",
          amount: 42,
        },
        { provider: "aws", serviceName: "S3", currency: "USD", chargeDay: "2026-11-04", amount: 5 },
      ],
    });
  });

  test("an aggregator beside a raw source for the same provider is not counted twice", () => {
    store([line({ billedCost: 40 })]);
    store([
      line({ source: "cloudhealth", billingAccountId: "ch", importId: "ch", billedCost: 40 }),
    ]);
    const r = readCostViewSpendForMonth(db, cfg, "2026-11", NOW);
    expect(r.ok && r.rows.reduce((a, x) => a + x.amount, 0)).toBe(40);
  });

  test("an authoritative choice decides which source is counted", () => {
    store([line({ billedCost: 40 })]);
    store([line({ source: "focus", billingAccountId: "f", importId: "f", billedCost: 7 })]);
    const r = readCostViewSpendForMonth(
      db,
      { ...cfg, authoritative: { aws: "focus" } },
      "2026-11",
      NOW,
    );
    expect(r.ok && r.rows.map((x) => x.amount)).toEqual([7]);
  });

  test("other months, carbon and quantity-only lines are not spend", () => {
    store([line({ billingPeriod: "2026-10", chargeDay: "2026-10-30", billedCost: 9 })]);
    store([
      line({
        source: CCF_SOURCE,
        billingAccountId: CCF_SOURCE,
        billedCost: 0,
        effectiveCost: null,
        priced: false,
        consumedQuantity: 3,
        consumedUnit: "kgCO2e",
      }),
    ]);
    expect(readCostViewSpendForMonth(db, cfg, "2026-11", NOW)).toEqual({ ok: true, rows: [] });
  });

  test("a cost config error fails closed", () => {
    expect(readCostViewSpendForMonth(db, { ...cfg, error: "bad rule" }, "2026-11", NOW)).toEqual({
      ok: false,
      error: "bad rule",
    });
  });

  test("CodeRabbit: the same lines stored in another order give the same sums, to the last bit", () => {
    const amounts = [0.1, 0.2, 0.3];
    const mk = (order: number[]) =>
      order.map((i) => line({ resourceId: `r${String(i)}`, billedCost: amounts[i] ?? 0 }));
    store(mk([0, 1, 2]));
    const a = readCostViewSpendForMonth(db, cfg, "2026-11", NOW);
    store(mk([2, 1, 0]));
    const b = readCostViewSpendForMonth(db, cfg, "2026-11", NOW);
    expect(b).toEqual(a);
  });
});
