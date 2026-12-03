import { describe, expect, test } from "bun:test";
import { CCF_SCOPE, ccfCarbonLines } from "./carbon-lines.ts";

function est(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cloudProvider: "AWS",
    accountId: "111111111111",
    accountName: "prod",
    serviceName: "EC2",
    region: "us-east-1",
    co2e: 0.5,
    kilowattHours: 12.25,
    cost: 99,
    usesAverageCPUConstant: false,
    ...over,
  };
}

const day = (d: string, estimates: unknown[]) => ({
  timestamp: `${d}T00:00:00.000Z`,
  serviceEstimates: estimates,
});

describe("ccfCarbonLines (Phase 8 S5a-1)", () => {
  test("one quantity-only kgCO2e line per grain; tonnes become kg; kWh in a tag; cost ignored", () => {
    const r = ccfCarbonLines([day("2026-10-03", [est()])], "2026-10");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const l = r.byProvider.get("aws")?.[0];
    expect(l).toMatchObject({
      source: "cloud_carbon_footprint",
      provider: "aws",
      billingAccountId: CCF_SCOPE,
      billingPeriod: "2026-10",
      chargeDay: "2026-10-03",
      subAccountId: "111111111111",
      serviceName: "EC2",
      regionId: "us-east-1",
      chargeCategory: "usage",
      billedCost: 0,
      effectiveCost: null,
      priced: false,
      currency: "USD",
      consumedQuantity: 500,
      consumedUnit: "kgCO2e",
      tags: { kwh: "12.25", carbon_source: "ccf" },
    });
  });

  test("the {data} wrapper is accepted", () => {
    const r = ccfCarbonLines({ data: [day("2026-10-03", [est()])] }, "2026-10");
    expect(r.ok && r.byProvider.get("aws")).toHaveLength(1);
  });

  test("two estimates differing only in accountName or the CPU flag merge, sums added", () => {
    const r = ccfCarbonLines(
      [
        day("2026-10-03", [
          est(),
          est({ accountName: "other", usesAverageCPUConstant: true, co2e: 0.25, kilowattHours: 1 }),
        ]),
      ],
      "2026-10",
    );
    const lines = r.ok ? (r.byProvider.get("aws") ?? []) : [];
    expect(lines).toHaveLength(1);
    expect(lines[0]?.consumedQuantity).toBe(750);
    expect(lines[0]?.tags["kwh"]).toBe("13.25");
  });

  test("two zero estimates on one grain are one line, never a UNIQUE collision", () => {
    const r = ccfCarbonLines(
      [day("2026-10-03", [est({ co2e: 0, kilowattHours: 0 }), est({ co2e: 0, kilowattHours: 0 })])],
      "2026-10",
    );
    expect(r.ok && r.byProvider.get("aws")).toHaveLength(1);
  });

  test("a missing, null or blank account or region is one value", () => {
    const r = ccfCarbonLines(
      [
        day("2026-10-03", [
          est({ accountId: undefined, region: null }),
          est({ accountId: " ", region: "" }),
        ]),
      ],
      "2026-10",
    );
    const lines = r.ok ? (r.byProvider.get("aws") ?? []) : [];
    expect(lines).toHaveLength(1);
    expect(lines[0]?.subAccountId).toBeNull();
    expect(lines[0]?.regionId).toBeNull();
  });

  test("providers are canonical slugs and grouped", () => {
    const r = ccfCarbonLines(
      [day("2026-10-03", [est(), est({ cloudProvider: "GCP" }), est({ cloudProvider: "AZURE" })])],
      "2026-10",
    );
    expect(r.ok && [...r.byProvider.keys()].sort()).toEqual(["aws", "azure", "gcp"]);
  });

  test("any bad estimate or day leaves the whole month unmapped", () => {
    const bad: unknown[] = [
      [day("2026-10-03", [est({ co2e: -1 })])],
      [day("2026-10-03", [est({ co2e: Number.NaN })])],
      [day("2026-10-03", [est({ kilowattHours: "1" })])],
      [day("2026-10-03", [est({ cloudProvider: "" })])],
      [day("2026-10-03", [est({ serviceName: undefined })])],
      [day("2026-11-01", [est()])],
      [day("2026-10-99", [est()])],
      [day("2026-02-30", [est()])],
      [{ timestamp: "nope", serviceEstimates: [est()] }],
      [{ timestamp: "2026-10-03T00:00:00Z", serviceEstimates: "x" }],
      [42],
      { rows: [] },
      "x",
    ];
    for (const b of bad) expect(ccfCarbonLines(b, "2026-10").ok).toBe(false);
    expect(ccfCarbonLines([day("2026-02-30", [est()])], "2026-02").ok).toBe(false);
    expect(ccfCarbonLines([day("2026-10-31", [est()])], "2026-10").ok).toBe(true);
  });

  test("an empty answer is an empty, valid month", () => {
    const r = ccfCarbonLines([], "2026-10");
    expect(r.ok && r.byProvider.size).toBe(0);
  });
});
