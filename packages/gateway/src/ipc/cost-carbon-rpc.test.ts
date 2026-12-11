import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { CCF_SOURCE, ccfCarbonLines } from "../finops/carbon-lines.ts";
import type { CarbonView } from "../finops/carbon-view.ts";
import { replaceCostLines } from "../finops/cost-line-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { CostRpcError, dispatchCostRpc } from "./cost-rpc.ts";

const NOW = Date.UTC(2026, 10, 20, 9);
let db: Database;
let vault: NimbusVault;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
});
afterEach(() => db.close());

const owner = () => ({ db, vault, now: () => NOW, caller: { kind: "cli" as const } });

async function carbon(params: unknown, ctx: Parameters<typeof dispatchCostRpc>[2] = owner()) {
  const r = await dispatchCostRpc("cost.carbon", params, ctx);
  if (r.kind !== "hit") throw new Error("miss");
  return r.value as CarbonView;
}

function storeCarbon(day: string): void {
  const r = ccfCarbonLines(
    [
      {
        timestamp: `${day}T00:00:00.000Z`,
        serviceEstimates: [
          { cloudProvider: "AWS", serviceName: "EC2", co2e: 0.5, kilowattHours: 3 },
        ],
      },
    ],
    day.slice(0, 7),
  );
  const lines = r.ok ? (r.byProvider.get("aws") ?? []) : [];
  const first = lines[0];
  if (first === undefined) throw new Error("no line");
  replaceCostLines(
    db,
    {
      source: first.source,
      provider: first.provider,
      billingAccountId: first.billingAccountId,
      billingPeriod: first.billingPeriod,
    },
    [day],
    lines,
  );
}

describe("cost.carbon (Phase 8 S5a-1)", () => {
  test("no carbon source configured is its own answer", async () => {
    expect((await carbon({})).status).toBe("not_configured");
  });

  test("the reply sums the stored carbon lines in the window; 30d by default", async () => {
    await vault.set("cloud_carbon_footprint.base_url", "https://ccf.example.test");
    storeCarbon("2026-11-10");
    storeCarbon("2026-09-01");
    const v = await carbon(undefined);
    expect(v.status).toBe("ok");
    expect(v.sources.map((b) => [b.source, b.totalKgCo2e, b.totalKwh])).toEqual([
      [CCF_SOURCE, 500, 3],
    ]);
    expect(v.freshness.map((f) => f.source)).toEqual([CCF_SOURCE]);
    expect((await carbon({ since: "90d" })).sources[0]?.totalKgCo2e).toBe(1000);
    expect((await carbon({ since: "7d" })).sources).toEqual([]);
  });

  test("configured with nothing in the window is no_data", async () => {
    await vault.set("cloud_carbon_footprint.base_url", "https://ccf.example.test");
    expect((await carbon({ since: "7d" })).status).toBe("no_data");
  });

  test("only 7d, 30d or 90d, and no other parameter", async () => {
    for (const p of [{ since: "14d" }, { since: 30 }, { period: "30d" }, [], "x"]) {
      await expect(carbon(p)).rejects.toBeInstanceOf(CostRpcError);
    }
  });

  test("a caller that is not the owner's CLI or desktop is refused", async () => {
    for (const caller of [undefined, { kind: "mcp" as const }]) {
      await expect(
        carbon({}, { db, vault, now: () => NOW, ...(caller === undefined ? {} : { caller }) }),
      ).rejects.toThrow("ERR_COST_FORBIDDEN_CLIENT");
    }
  });

  test("without a vault, a carbon source counts as configured once it holds a line or a gap", async () => {
    const noVault = { db, now: () => NOW, caller: { kind: "cli" as const } };
    expect((await carbon({}, noVault)).status).toBe("not_configured");
    storeCarbon("2026-11-10");
    expect((await carbon({}, noVault)).status).toBe("ok");
  });

  test("S5a-2: a Climatiq key alone counts as a configured carbon source", async () => {
    await vault.set("climatiq.api_key", "cq");
    expect((await carbon({})).status).toBe("no_data");
  });

  test("S5a-3: --since 7d on the 15th still shows the month's imported Watershed figure; an import is a configured source", async () => {
    const day15 = Date.UTC(2026, 10, 15, 9);
    const ws = {
      source: "watershed",
      provider: "aws",
      billingAccountId: "watershed",
      billingPeriod: "2026-11",
      chargeDay: "2026-11-01",
      subAccountId: null,
      subAccountName: null,
      serviceName: "EC2",
      serviceCategory: null,
      regionId: null,
      resourceId: null,
      resourceName: null,
      skuId: null,
      chargeCategory: "usage" as const,
      billedCost: 0,
      effectiveCost: null,
      currency: "USD",
      tags: { carbon_source: "watershed", grain: "month", basis: "location" },
      repo: null,
      workflow: null,
      model: null,
      importId: "watershed:0123456789abcdef",
      consumedQuantity: 900,
      consumedUnit: "kgCO2e",
      priced: false,
    };
    replaceCostLines(
      db,
      {
        source: "watershed",
        provider: "aws",
        billingAccountId: "watershed",
        billingPeriod: "2026-11",
      },
      ["2026-11-01"],
      [ws],
    );
    const v = await carbon(
      { since: "7d" },
      { db, vault, now: () => day15, caller: { kind: "cli" } },
    );
    expect(v.status).toBe("ok");
    expect(v.sources.map((b) => [b.source, b.grain, b.totalKgCo2e, b.months])).toEqual([
      ["watershed", "month", 900, ["2026-11"]],
    ]);
  });

  test("final review: Watershed's freshness is its newest month, never a day, never provisional", async () => {
    const day15 = Date.UTC(2026, 10, 15, 9);
    replaceCostLines(
      db,
      {
        source: "watershed",
        provider: "aws",
        billingAccountId: "watershed",
        billingPeriod: "2026-11",
      },
      ["2026-11-01"],
      [
        {
          source: "watershed",
          provider: "aws",
          billingAccountId: "watershed",
          billingPeriod: "2026-11",
          chargeDay: "2026-11-01",
          subAccountId: null,
          subAccountName: null,
          serviceName: "EC2",
          serviceCategory: null,
          regionId: null,
          resourceId: null,
          resourceName: null,
          skuId: null,
          chargeCategory: "usage",
          billedCost: 0,
          effectiveCost: null,
          currency: "USD",
          tags: { carbon_source: "watershed", grain: "month", basis: "location" },
          repo: null,
          workflow: null,
          model: null,
          importId: "watershed:0123456789abcdef",
          consumedQuantity: 1,
          consumedUnit: "kgCO2e",
          priced: false,
        },
      ],
    );
    const v = await carbon({}, { db, vault, now: () => day15, caller: { kind: "cli" } });
    expect(v.freshness.find((f) => f.source === "watershed")).toMatchObject({
      // The month, not a day: the import does not establish how much of the month the export covers.
      lastDay: "2026-11",
      provisionalFrom: null,
    });
  });
});
