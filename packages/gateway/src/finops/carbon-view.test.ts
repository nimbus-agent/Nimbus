import { describe, expect, test } from "bun:test";
import { CCF_SOURCE, ccfCarbonLines } from "./carbon-lines.ts";
import { type CarbonViewInput, carbonView } from "./carbon-view.ts";
import type { CostLine } from "./cost-line.ts";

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
    expect(v.totalKgCo2e).toBeCloseTo(1050, 6);
    expect(v.totalKwh).toBeCloseTo(21, 6);
    expect(v.byProvider.map((p) => [p.provider, Math.round(p.kgCo2e)])).toEqual([
      ["aws", 850],
      ["gcp", 200],
    ]);
    expect(v.topServices[0]).toMatchObject({ provider: "aws", service: "EC2" });
    expect(v.topServices[0]?.kgCo2e).toBeCloseTo(750, 6);
    expect(v.days).toBe(2);
    expect(v.freshness.map((f) => f.source)).toEqual([CCF_SOURCE]);
    expect(v.freshness[0]?.unpriced).toBeUndefined();
  });

  test("top services stop at ten", () => {
    const many = lines(
      Array.from({ length: 12 }, (_, i) => e("AWS", `svc-${String(i)}`, (i + 1) / 100, 1)),
    );
    const v = carbonView(input({ lines: many }));
    expect(v.topServices).toHaveLength(10);
    expect(v.topServices[0]?.service).toBe("svc-11");
  });

  test("lines outside the window or in another unit are not counted", () => {
    const outside = lines([e("AWS", "EC2", 1, 1)], "2026-10-30");
    const money: CostLine = {
      ...(lines([e("AWS", "EC2", 1, 1)])[0] as CostLine),
      consumedUnit: "TiB",
    };
    const v = carbonView(input({ lines: [...outside, money] }));
    expect(v.totalKgCo2e).toBe(0);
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
});
