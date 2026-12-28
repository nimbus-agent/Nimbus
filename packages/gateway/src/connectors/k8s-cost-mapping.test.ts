import { describe, expect, test } from "bun:test";
import { rollUpCostPointsDetailed } from "../finops/cost-rollup.ts";
import { k8sCostAllocationItem, mapK8sCostRow } from "./k8s-cost-mapping.ts";

const ctx = { service: "opencost", scopeId: "default", aggregate: "namespace" } as const;

// The 0.27 connectors' cost-kit row (shared/cost-kit.ts): one group, the aggregate key.
const ROW = {
  date: "2026-11-20",
  amount: 3.25,
  currency: null,
  groups: [{ name: "namespace", value: "kube-system" }],
};

function keyed(key: unknown) {
  return { ...ROW, groups: [{ name: "namespace", value: key }] };
}

describe("mapK8sCostRow", () => {
  test("maps one namespace-day to a point with no currency", () => {
    const p = mapK8sCostRow(ROW, ctx);
    expect(p).toMatchObject({
      dimensionKind: "namespace",
      dimensionKey: null,
      dimensionValue: "kube-system",
      groupings: ["namespace"],
      dayMs: Date.UTC(2026, 10, 20),
      amount: 3.25,
      currency: null,
      provider: null,
      cloudService: null,
    });
  });

  test("the same key under another aggregate or service is another series", () => {
    const a = mapK8sCostRow(ROW, ctx);
    const b = mapK8sCostRow(ROW, { ...ctx, aggregate: "controller" });
    const c = mapK8sCostRow(ROW, { ...ctx, service: "kubecost" });
    expect(b?.dimensionKind).toBe("controller");
    expect(a?.seriesHash).not.toBe(b?.seriesHash);
    expect(a?.seriesKey).not.toBe(c?.seriesKey);
  });

  test("a leap day is a real day", () => {
    expect(mapK8sCostRow({ ...ROW, date: "2024-02-29" }, ctx)?.dayMs).toBe(Date.UTC(2024, 1, 29));
  });

  test("a long key is bounded and keeps a hash suffix", () => {
    const p = mapK8sCostRow(keyed("n".repeat(500)), ctx);
    expect(p?.dimensionValue.length).toBeLessThanOrEqual(200);
  });

  test.each([
    ["not an object", 7],
    ["no date", { amount: 1, groups: ROW.groups }],
    ["date not YYYY-MM-DD", { ...ROW, date: "2026-11-20T00:00:00Z" }],
    ["impossible date", { ...ROW, date: "2026-13-45" }],
    [
      "a day the month does not have (Date.parse rolls it to March 2)",
      { ...ROW, date: "2026-02-30" },
    ],
    ["April 31", { ...ROW, date: "2026-04-31" }],
    ["empty key", keyed("")],
    ["null key", keyed(null)],
    ["no group", { ...ROW, groups: [] }],
    ["groups not an array", { ...ROW, groups: {} }],
    ["string amount", { ...ROW, amount: "3" }],
    ["NaN amount", { ...ROW, amount: Number.NaN }],
    ["the pre-0.27 allocation row", { date: "2026-11-20", key: "a", totalCost: 1 }],
  ])("%s is not a point", (_name, raw) => {
    expect(mapK8sCostRow(raw, ctx)).toBeNull();
  });
});

describe("k8sCostAllocationItem", () => {
  test("is a metadata-only cost_allocation row of its own service", () => {
    const point = mapK8sCostRow(ROW, ctx);
    if (point === null) throw new Error("no point");
    const syncedAt = Date.UTC(2026, 11, 1);
    const { rows } = rollUpCostPointsDetailed([point], {
      service: "opencost",
      scopeId: "default",
      maxSeries: 10,
      existingSeriesHashes: new Set(),
      syncedAt,
    });
    const first = rows[0];
    if (first === undefined) throw new Error("no row");
    const item = k8sCostAllocationItem("opencost", first, syncedAt);
    expect(item).toMatchObject({
      service: "opencost",
      type: "cost_allocation",
      url: null,
      canonicalUrl: null,
      title: "kube-system 2026-11-20 3.25",
    });
    expect(item.metadata).toMatchObject({ amount: 3.25, currency: null, finalized: true });
    expect(item.externalId).toBe(first.externalId);
  });
});
