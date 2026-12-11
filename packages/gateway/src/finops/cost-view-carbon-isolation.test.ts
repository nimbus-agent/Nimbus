// Phase 8 S5a-1: carbon lines (`cloud_carbon_footprint`, kgCO2e, quantity-only) never reach a cost view. The view
// input with them stored, and with a carbon sync gap recorded, must equal the input without them: lines, freshness,
// currencies, excluded sources, present days, source gaps and notes. A non-USD account gains no USD from them.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { LocalIndex } from "../index/local-index.ts";
import { setSchedulerCursor, upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { CCF_SOURCE, ccfCarbonLines } from "./carbon-lines.ts";
import type { CostLine } from "./cost-line.ts";
import { replaceCostLines } from "./cost-line-store.ts";
import { COST_SYNC_CURSOR_PREFIXES, encodeCostSyncCursor } from "./cost-source-gaps.ts";
import { CARBON_SOURCES, gatherCostViewInput } from "./cost-view-input.ts";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => db.close());

const NOW = Date.UTC(2026, 10, 20, 9);
const RANGE = { fromDay: "2026-11-01", toDay: "2026-11-30", label: "November 2026" };
const cfg = { rules: [], authoritative: {}, error: null };

function billing(day: string, cost: number): CostLine {
  return {
    source: "aws_billing",
    provider: "aws",
    billingAccountId: "111111111111",
    billingPeriod: "2026-11",
    chargeDay: day,
    subAccountId: "111111111111",
    subAccountName: null,
    serviceName: "EC2",
    serviceCategory: null,
    regionId: null,
    resourceId: null,
    resourceName: null,
    skuId: null,
    chargeCategory: "usage",
    billedCost: cost,
    effectiveCost: cost,
    currency: "EUR",
    tags: {},
    repo: null,
    workflow: null,
    model: null,
    importId: "aws_billing:x:2026-11",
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

function carbon(): readonly CostLine[] {
  const r = ccfCarbonLines(
    [
      {
        timestamp: "2026-11-05T00:00:00.000Z",
        serviceEstimates: [
          {
            cloudProvider: "AWS",
            serviceName: "EC2",
            accountId: "1",
            region: "us-east-1",
            co2e: 0.4,
            kilowattHours: 9,
          },
        ],
      },
    ],
    "2026-11",
  );
  return r.ok ? (r.byProvider.get("aws") ?? []) : [];
}

function recordCarbonGap(): void {
  upsertSchedulerRegistration(db, CCF_SOURCE, 3_600_000, NOW, false);
  setSchedulerCursor(
    db,
    CCF_SOURCE,
    encodeCostSyncCursor(COST_SYNC_CURSOR_PREFIXES.cloud_carbon_footprint, {
      gaps: { cloud_carbon_footprint: "CCF reported partial data for 2026-11" },
      synced: {},
      pending: {},
    }),
  );
}

test("carbon lines and a carbon gap leave every part of the cost view input unchanged", () => {
  store([billing("2026-11-03", 40), billing("2026-11-04", 12)]);
  const without = gatherCostViewInput(db, cfg, RANGE, NOW);
  const lines = carbon();
  expect(lines[0]?.source).toBe(CCF_SOURCE);
  store(lines);
  recordCarbonGap();
  const withCarbon = gatherCostViewInput(db, cfg, RANGE, NOW);
  expect(withCarbon.lines).toEqual(without.lines);
  expect(withCarbon.lastDays).toEqual(without.lastDays);
  expect(withCarbon.knownCurrencies).toEqual(["EUR"]);
  expect(withCarbon.excludedSources).toEqual(without.excludedSources);
  expect([...(withCarbon.presentDays ?? [])].sort()).toEqual(
    [...(without.presentDays ?? [])].sort(),
  );
  expect([...(withCarbon.sourceGaps?.keys() ?? [])]).toEqual([
    ...(without.sourceGaps?.keys() ?? []),
  ]);
  expect(withCarbon.notes).toEqual(without.notes);
  expect(withCarbon.empty).toBe(without.empty);
});

test("only carbon lines stored: the cost views are still empty", () => {
  store(carbon());
  const input = gatherCostViewInput(db, cfg, RANGE, NOW);
  expect(input.empty).toBe(true);
  expect(input.lines).toEqual([]);
  expect(input.knownCurrencies).toEqual([]);
});

test("an authoritative aws source does not list carbon as excluded", () => {
  store([billing("2026-11-03", 40)]);
  store(carbon());
  const input = gatherCostViewInput(
    db,
    { ...cfg, authoritative: { aws: "aws_billing" } },
    RANGE,
    NOW,
  );
  expect(input.excludedSources.map((e) => e.source)).not.toContain(CCF_SOURCE);
});

test("the CCF source is a carbon source", () => {
  expect(CARBON_SOURCES.has(CCF_SOURCE)).toBe(true);
});
