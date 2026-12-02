import { describe, expect, test } from "bun:test";

import {
  CLIMATIQ_SCOPE,
  CLIMATIQ_SOURCE,
  climatiqGroups,
  climatiqLines,
} from "./climatiq-lines.ts";
import type { CostSpendRow } from "./cost-spend-read.ts";

const row = (over: Partial<CostSpendRow>): CostSpendRow => ({
  provider: "aws",
  serviceName: "EC2",
  currency: "USD",
  chargeDay: "2026-11-03",
  amount: 10,
  ...over,
});
const result = (kg: number, factor = "f1", method = "ar5") => ({ kg, factor, method });

describe("climatiqGroups (Phase 8 S5a-2)", () => {
  test("one group per (provider, service, currency) with the month's money", () => {
    const { groups, skipped } = climatiqGroups([
      row({ amount: 10 }),
      row({ chargeDay: "2026-11-04", amount: 30 }),
      row({ currency: "EUR", amount: 5 }),
      row({ serviceName: "S3", amount: 2 }),
    ]);
    expect(skipped).toBe(0);
    expect(groups.map((g) => [g.provider, g.serviceName, g.currency, g.money])).toEqual([
      ["aws", "EC2", "EUR", 5],
      ["aws", "EC2", "USD", 40],
      ["aws", "S3", "USD", 2],
    ]);
  });

  test("a zero or credit-net group is skipped and counted", () => {
    const { groups, skipped } = climatiqGroups([
      row({ amount: 10 }),
      row({ chargeDay: "2026-11-04", amount: -10 }),
      row({ serviceName: "S3", amount: -3 }),
      row({ serviceName: "Lambda", amount: 4 }),
    ]);
    expect(groups.map((g) => g.serviceName)).toEqual(["Lambda"]);
    expect(skipped).toBe(2);
  });
});

describe("climatiqLines (Phase 8 S5a-2)", () => {
  test("each group's kg is spread over its positive days by their share of its money, exactly", () => {
    const { groups } = climatiqGroups([
      row({ chargeDay: "2026-11-03", amount: 10 }),
      row({ chargeDay: "2026-11-04", amount: 30 }),
      row({ chargeDay: "2026-11-05", amount: 0.1 }),
    ]);
    const byProvider = climatiqLines(groups, [result(123.456)], "2026-11");
    const lines = byProvider.get("aws") ?? [];
    const total = lines.reduce((a, l) => a + (l.consumedQuantity ?? 0), 0);
    expect(Math.abs(total - 123.456)).toBeLessThan(1e-9);
    const d4 = lines.find((l) => l.chargeDay === "2026-11-04");
    expect(d4?.consumedQuantity).toBeCloseTo((123.456 * 30) / 40.1, 9);
    expect(d4).toMatchObject({
      source: CLIMATIQ_SOURCE,
      billingAccountId: CLIMATIQ_SCOPE,
      billingPeriod: "2026-11",
      serviceName: "EC2",
      subAccountId: null,
      regionId: null,
      billedCost: 0,
      effectiveCost: null,
      priced: false,
      consumedUnit: "kgCO2e",
      tags: { carbon_source: "climatiq", method: "ar5", factor: "f1", basis: "spend" },
    });
    expect(d4?.tags["kwh"]).toBeUndefined();
  });

  test("a credit day gets no line and the kg is conserved over the positive days", () => {
    const { groups } = climatiqGroups([
      row({ chargeDay: "2026-11-03", amount: 50 }),
      row({ chargeDay: "2026-11-04", amount: -20 }),
      row({ chargeDay: "2026-11-05", amount: 50 }),
    ]);
    expect(groups[0]?.money).toBe(80);
    const lines = climatiqLines(groups, [result(10)], "2026-11").get("aws") ?? [];
    expect(lines.map((l) => l.chargeDay)).toEqual(["2026-11-03", "2026-11-05"]);
    expect(lines.every((l) => (l.consumedQuantity ?? 0) >= 0)).toBe(true);
    expect(lines.map((l) => l.consumedQuantity)).toEqual([5, 5]);
  });

  test("two currency groups of one service merge per day; factor and method kept only when they agree", () => {
    const { groups } = climatiqGroups([
      row({ currency: "USD", amount: 10 }),
      row({ currency: "EUR", amount: 10 }),
    ]);
    const same = climatiqLines(groups, [result(1), result(2)], "2026-11").get("aws") ?? [];
    expect(same).toHaveLength(1);
    expect(same[0]?.consumedQuantity).toBe(3);
    expect(same[0]?.tags["factor"]).toBe("f1");
    const mixed =
      climatiqLines(groups, [result(1, "f1"), result(2, "f2", "ar6")], "2026-11").get("aws") ?? [];
    expect([mixed[0]?.tags["factor"], mixed[0]?.tags["method"]]).toEqual(["mixed", "mixed"]);
  });

  test("lines are grouped by provider", () => {
    const { groups } = climatiqGroups([row({}), row({ provider: "gcp", serviceName: "BigQuery" })]);
    expect([...climatiqLines(groups, [result(1), result(1)], "2026-11").keys()].sort()).toEqual([
      "aws",
      "gcp",
    ]);
  });
});

describe("CodeRabbit on #2287", () => {
  test("a group whose credits cancel its charges is skipped despite float residue; a real small charge is kept", () => {
    const { groups, skipped } = climatiqGroups([
      row({ chargeDay: "2026-11-03", amount: 0.1 }),
      row({ chargeDay: "2026-11-04", amount: 0.2 }),
      row({ chargeDay: "2026-11-05", amount: -0.3 }),
      row({ serviceName: "S3", amount: 0.01 }),
    ]);
    expect(groups.map((g) => g.serviceName)).toEqual(["S3"]);
    expect(skipped).toBe(1);
  });
});
