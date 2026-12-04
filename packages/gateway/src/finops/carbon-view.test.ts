import { describe, expect, test } from "bun:test";
import { CCF_SOURCE, ccfCarbonLines } from "./carbon-lines.ts";
import { type CarbonViewInput, carbonView } from "./carbon-view.ts";
import { CLIMATIQ_SOURCE } from "./climatiq-lines.ts";
import type { CostLine } from "./cost-line.ts";
import { WATERSHED_SOURCE } from "./watershed-export.ts";

const NOW = Date.UTC(2026, 10, 20, 9);
const RANGE = { fromDay: "2026-11-01", toDay: "2026-11-30", label: "last 30 days" };

function lines(estimates: Record<string, unknown>[], day = "2026-11-05"): CostLine[] {
  const r = ccfCarbonLines(
    [{ timestamp: `${day}T00:00:00.000Z`, serviceEstimates: estimates }],
    day.slice(0, 7),
  );
  if (!r.ok) throw new Error(r.reason);
  return [...r.byProvider.values()].flat();
}

const e = (cloudProvider: string, serviceName: string, co2e: number, kilowattHours: number) => ({
  cloudProvider,
  serviceName,
  co2e,
  kilowattHours,
});

function input(over: Partial<CarbonViewInput> = {}): CarbonViewInput {
  return {
    lines: [],
    range: RANGE,
    nowMs: NOW,
    lastDays: [],
    sourceGaps: new Map(),
    configured: [CCF_SOURCE],
    ...over,
  };
}

describe("carbonView (Phase 8 S5a-1)", () => {
  test("totals, by provider, top services and days", () => {
    const all = [
      ...lines([
        e("AWS", "EC2", 0.5, 10),
        e("AWS", "S3", 0.1, 2),
        e("GCP", "Compute Engine", 0.2, 4),
      ]),
      ...lines([e("AWS", "EC2", 0.25, 5)], "2026-11-06"),
    ];
    const v = carbonView(
      input({ lines: all, lastDays: [{ source: CCF_SOURCE, lastDay: "2026-11-06" }] }),
    );
    expect(v.status).toBe("ok");
    const b = v.sources[0];
    expect(v.sources).toHaveLength(1);
    expect(b?.source).toBe(CCF_SOURCE);
    expect(b?.basis).toBe("usage");
    expect(b?.totalKgCo2e).toBeCloseTo(1050, 6);
    expect(b?.totalKwh).toBeCloseTo(21, 6);
    expect(b?.byProvider.map((p) => [p.provider, Math.round(p.kgCo2e)])).toEqual([
      ["aws", 850],
      ["gcp", 200],
    ]);
    expect(b?.topServices[0]).toMatchObject({ provider: "aws", service: "EC2" });
    expect(b?.topServices[0]?.kgCo2e).toBeCloseTo(750, 6);
    expect(b?.days).toBe(2);
    expect(v.freshness.map((f) => f.source)).toEqual([CCF_SOURCE]);
    expect(v.freshness[0]?.unpriced).toBeUndefined();
  });

  test("top services stop at ten", () => {
    const many = lines(
      Array.from({ length: 12 }, (_, i) => e("AWS", `svc-${String(i)}`, (i + 1) / 100, 1)),
    );
    const v = carbonView(input({ lines: many }));
    expect(v.sources[0]?.topServices).toHaveLength(10);
    expect(v.sources[0]?.topServices[0]?.service).toBe("svc-11");
  });

  test("lines outside the window or in another unit are not counted", () => {
    const outside = lines([e("AWS", "EC2", 1, 1)], "2026-10-30");
    const money: CostLine = {
      ...(lines([e("AWS", "EC2", 1, 1)])[0] as CostLine),
      consumedUnit: "TiB",
    };
    const v = carbonView(input({ lines: [...outside, money] }));
    expect(v.sources).toEqual([]);
    expect(v.status).toBe("no_data");
  });

  test("not configured, configured and empty, and a gap are three different answers", () => {
    expect(carbonView(input({ configured: [] })).status).toBe("not_configured");
    expect(carbonView(input()).status).toBe("no_data");
    const gap = carbonView(
      input({
        sourceGaps: new Map([[CCF_SOURCE, ["CCF reported partial data for 2026-11"]]]),
        lastDays: [{ source: CCF_SOURCE, lastDay: "2026-11-05" }],
      }),
    );
    expect(gap.freshness[0]?.gap).toBe("CCF reported partial data for 2026-11");
  });

  test("a gap on a source with no stored line is still shown", () => {
    const v = carbonView(input({ sourceGaps: new Map([[CCF_SOURCE, ["unreachable"]]]) }));
    expect(v.freshness.map((f) => [f.source, f.gap])).toEqual([[CCF_SOURCE, "unreachable"]]);
  });

  test("S5a-2: two carbon sources are two blocks, never summed; Climatiq has no kWh", () => {
    const cq: CostLine = {
      ...(lines([e("AWS", "EC2", 1, 1)])[0] as CostLine),
      source: CLIMATIQ_SOURCE,
      billingAccountId: CLIMATIQ_SOURCE,
      consumedQuantity: 40,
      tags: { carbon_source: "climatiq", basis: "spend", method: "ar5", factor: "f" },
    };
    const v = carbonView(
      input({
        lines: [...lines([e("AWS", "EC2", 0.5, 10)]), cq],
        configured: [CCF_SOURCE, CLIMATIQ_SOURCE],
      }),
    );
    expect(v.sources.map((b) => [b.source, b.basis, b.totalKgCo2e, b.totalKwh])).toEqual([
      [CCF_SOURCE, "usage", 500, 10],
      [CLIMATIQ_SOURCE, "spend", 40, null],
    ]);
    expect(v.sources[1]?.note).toContain("EXIOBASE");
    expect(Object.keys(v)).not.toContain("totalKgCo2e");
  });

  test("S5a-3: a month-grain Watershed line is its own monthly block, never spread to days or summed", () => {
    const daily = lines([e("AWS", "EC2", 0.5, 10)], "2026-11-10");
    const ws: CostLine = {
      ...(daily[0] as CostLine),
      source: WATERSHED_SOURCE,
      billingAccountId: WATERSHED_SOURCE,
      billingPeriod: "2026-11",
      chargeDay: "2026-11-01",
      consumedQuantity: 900,
      tags: { carbon_source: "watershed", grain: "month", basis: "location" },
    };
    const v = carbonView(
      input({
        lines: [...daily, ws],
        range: { fromDay: "2026-11-08", toDay: "2026-11-14", label: "last 7 days" },
        configured: [CCF_SOURCE],
      }),
    );
    expect(v.sources.map((b) => [b.source, b.grain, b.totalKgCo2e, b.totalKwh])).toEqual([
      [CCF_SOURCE, "day", 500, 10],
      [WATERSHED_SOURCE, "month", 900, null],
    ]);
    expect(v.sources[1]?.months).toEqual(["2026-11"]);
    expect(v.sources[1]?.note).toContain("monthly");
  });

  test("S5a-3: a month-grain line outside the window's months is not shown", () => {
    const ws: CostLine = {
      ...(lines([e("AWS", "EC2", 1, 1)])[0] as CostLine),
      source: WATERSHED_SOURCE,
      billingPeriod: "2026-10",
      chargeDay: "2026-10-01",
      tags: { carbon_source: "watershed", grain: "month", basis: "location" },
    };
    expect(carbonView(input({ lines: [ws] })).sources).toEqual([]);
  });

  test("final review: location- and market-based Watershed months are two blocks, never added", () => {
    const base = lines([e("AWS", "EC2", 1, 1)])[0] as CostLine;
    const ws = (month: string, basis: string, kg: number): CostLine => ({
      ...base,
      source: WATERSHED_SOURCE,
      billingAccountId: WATERSHED_SOURCE,
      billingPeriod: month,
      chargeDay: `${month}-01`,
      consumedQuantity: kg,
      tags: { carbon_source: "watershed", grain: "month", basis },
    });
    const v = carbonView(
      input({
        lines: [ws("2026-10", "location", 100), ws("2026-11", "market", 40)],
        range: { fromDay: "2026-10-01", toDay: "2026-11-30", label: "last 60 days" },
      }),
    );
    expect(v.sources.map((b) => [b.source, b.totalKgCo2e, b.months])).toEqual([
      [WATERSHED_SOURCE, 100, ["2026-10"]],
      [WATERSHED_SOURCE, 40, ["2026-11"]],
    ]);
    expect(v.sources[0]?.note).toContain("location-based");
    expect(v.sources[1]?.note).toContain("market-based");
  });
});
