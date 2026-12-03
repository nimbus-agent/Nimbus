import { describe, expect, test } from "bun:test";

import { costRunner } from "./cost.ts";
import { parseCostCarbonArgs, runCostCarbonWith } from "./cost-carbon.ts";

const RANGE = { fromDay: "2026-10-22", toDay: "2026-11-20", label: "last 30 days" };

const CCF = {
  source: "cloud_carbon_footprint",
  basis: "usage",
  grain: "day",
  months: [],
  note: "Cloud Carbon Footprint: estimated from your cloud usage",
  totalKgCo2e: 1050,
  totalKwh: 21,
  byProvider: [
    { provider: "aws", kgCo2e: 850, kwh: 17 },
    { provider: "gcp", kgCo2e: 200, kwh: 4 },
  ],
  topServices: [
    { provider: "aws", service: "EC2\u001b[31m", kgCo2e: 750 },
    { provider: "gcp", service: "Compute Engine", kgCo2e: 200 },
  ],
  days: 2,
};

const CLIMATIQ = {
  source: "climatiq",
  basis: "spend",
  grain: "day",
  months: [],
  note: "Climatiq: a spend-based estimate (EXIOBASE factors, not provider-specific)",
  totalKgCo2e: 300,
  totalKwh: null,
  byProvider: [{ provider: "aws", kgCo2e: 300, kwh: null }],
  topServices: [{ provider: "aws", service: "EC2", kgCo2e: 300 }],
  days: 30,
};

const WATERSHED = {
  source: "watershed",
  basis: "footprint",
  grain: "month",
  months: ["2026-10", "2026-11"],
  note: "Watershed: your imported footprint, monthly figures for each calendar month in the window",
  totalKgCo2e: 900,
  totalKwh: null,
  byProvider: [{ provider: "aws", kgCo2e: 900, kwh: null }],
  topServices: [{ provider: "aws", service: "EC2", kgCo2e: 900 }],
  days: 0,
};

const OK = {
  range: RANGE,
  status: "ok",
  sources: [CCF],
  freshness: [{ source: "cloud_carbon_footprint", lastDay: "2026-11-19", provisionalFrom: null }],
};

function sink() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, s: { out: (t: string) => out.push(t), err: (t: string) => err.push(t) } };
}

function ipc(reply: unknown) {
  const calls: [string, unknown][] = [];
  return {
    calls,
    c: {
      call: async (m: string, p?: unknown) => {
        calls.push([m, p]);
        return reply;
      },
    },
  };
}

describe("nimbus cost carbon (Phase 8 S5a-1)", () => {
  test("arguments: --since 7d|30d|90d and --json only", () => {
    expect(parseCostCarbonArgs([])).toEqual({ json: false });
    expect(parseCostCarbonArgs(["--since", "90d", "--json"])).toEqual({ json: true, since: "90d" });
    expect(parseCostCarbonArgs(["--since=7d"])).toEqual({ json: false, since: "7d" });
    for (const bad of [["--since", "14d"], ["--since"], ["--period", "30d"], ["extra"]]) {
      expect(parseCostCarbonArgs(bad)).toBeUndefined();
    }
  });

  test("the table: totals, providers, top services, freshness; vendor strings are cleaned", async () => {
    const o = sink();
    const i = ipc(OK);
    expect(await runCostCarbonWith(i.c, { json: false, since: "30d" }, o.s)).toBe(0);
    expect(i.calls).toEqual([["cost.carbon", { since: "30d" }]]);
    const text = o.out.join("");
    expect(text).toContain("Carbon, last 30 days (2026-10-22 to 2026-11-20)");
    expect(text).toContain("1,050 kgCO2e");
    expect(text).toContain("21 kWh");
    expect(text).toContain("aws");
    expect(text).toContain("aws/EC2");
    expect(text).not.toContain("\u001b");
    expect(text).toContain("Source cloud_carbon_footprint: data up to 2026-11-19");
    expect(text).toContain("estimates, not money");
  });

  test("--json prints the reply as is", async () => {
    const o = sink();
    await runCostCarbonWith(ipc(OK).c, { json: true }, o.s);
    expect(JSON.parse(o.out.join(""))).toMatchObject({
      status: "ok",
      sources: [{ totalKgCo2e: 1050 }],
    });
  });

  test("not configured names the auth command and exits 1", async () => {
    const o = sink();
    const code = await runCostCarbonWith(
      ipc({ ...OK, status: "not_configured", sources: [], freshness: [] }).c,
      { json: false },
      o.s,
    );
    expect(code).toBe(1);
    expect(o.out.join("")).toContain(
      "nimbus connector auth cloud_carbon_footprint --api-base <url>",
    );
  });

  test("configured with nothing in the window says so and shows the sync gap", async () => {
    const o = sink();
    const code = await runCostCarbonWith(
      ipc({
        ...OK,
        status: "no_data",
        sources: [],
        freshness: [
          {
            source: "cloud_carbon_footprint",
            lastDay: null,
            provisionalFrom: null,
            gap: "CCF refused",
          },
        ],
      }).c,
      { json: false },
      o.s,
    );
    expect(code).toBe(0);
    expect(o.out.join("")).toContain("No carbon estimates in the last 30 days");
    expect(o.out.join("")).toContain("CCF refused");
  });

  test("a reply of the wrong shape is an error, never a made-up zero", async () => {
    const o = sink();
    expect(await runCostCarbonWith(ipc({ status: "ok" }).c, { json: false }, o.s)).toBe(1);
    expect(o.err.join("")).toContain("unexpected");
  });

  test("CodeRabbit: a malformed nested entry is the unexpected-reply error, never a crash", async () => {
    for (const bad of [
      { ...OK, freshness: [null] },
      { ...OK, sources: [{ ...CCF, byProvider: [{ provider: 1, kgCo2e: 1, kwh: 1 }] }] },
      { ...OK, sources: [{ ...CCF, topServices: [{ provider: "aws", kgCo2e: 1 }] }] },
      { ...OK, range: { fromDay: "2026-10-22" } },
      { ...OK, sources: [{ ...CCF, days: "2" }] },
      { ...OK, sources: [{ ...CCF, basis: "guess" }] },
      { ...OK, sources: null },
    ]) {
      const o = sink();
      expect(await runCostCarbonWith(ipc(bad).c, { json: false }, o.s)).toBe(1);
      expect(o.err.join("")).toContain("unexpected");
    }
    const ok = sink();
    expect(
      await runCostCarbonWith(ipc({ ...OK, sources: [], freshness: [] }).c, { json: false }, ok.s),
    ).toBe(0);
  });

  test("S5a-2: two sources are two blocks, never one total; Climatiq shows no kWh", async () => {
    const o = sink();
    await runCostCarbonWith(ipc({ ...OK, sources: [CCF, CLIMATIQ] }).c, { json: false }, o.s);
    const text = o.out.join("");
    expect(text).toContain("Cloud Carbon Footprint: estimated from your cloud usage");
    expect(text).toContain(
      "Climatiq: a spend-based estimate (EXIOBASE factors, not provider-specific)",
    );
    expect(text).toContain("300 kgCO2e, 30 days with data");
    expect(text).not.toContain("1,350");
    expect(text).toContain("never added together");
  });

  test("S5a-3: a monthly block names its months, never days", async () => {
    const o = sink();
    await runCostCarbonWith(ipc({ ...OK, sources: [CCF, WATERSHED] }).c, { json: false }, o.s);
    const text = o.out.join("");
    expect(text).toContain("900 kgCO2e, monthly figures for 2026-10, 2026-11");
    expect(text).not.toContain("0 days with data");
  });

  test("S5a-3: the not-set-up line names every carbon source", async () => {
    const o = sink();
    await runCostCarbonWith(
      ipc({ ...OK, status: "not_configured", sources: [], freshness: [] }).c,
      { json: false },
      o.s,
    );
    const text = o.out.join("");
    expect(text).toContain("nimbus connector auth cloud_carbon_footprint --api-base <url>");
    expect(text).toContain("nimbus connector auth climatiq --token <api_key>");
    expect(text).toContain("nimbus cost carbon import <dir>");
  });

  test("nimbus cost routes carbon", () => {
    expect(costRunner(["carbon"], sink().s)).toBeDefined();
    expect(costRunner(["carbon", "--since", "1y"], sink().s)).toBeUndefined();
  });
});
