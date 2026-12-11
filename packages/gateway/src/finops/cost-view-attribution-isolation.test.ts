// Phase 8 S4a: attribution lines (`bigquery_jobs`, quantity-only) never reach a cost view. The view input with them
// stored must equal the view input without them: lines, freshness, currencies, excluded sources, present days,
// source gaps and notes. A non-USD billing account must not gain a USD currency from them.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { LocalIndex } from "../index/local-index.ts";
import { BIGQUERY_JOBS_SOURCE, bigqueryJobsLines } from "./bigquery-jobs-lines.ts";
import type { CostLine } from "./cost-line.ts";
import { replaceCostLines } from "./cost-line-store.ts";
import { gatherCostViewInput } from "./cost-view-input.ts";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => db.close());

const NOW = Date.UTC(2026, 10, 20, 9);
const RANGE = { fromDay: "2026-11-01", toDay: "2026-11-30", label: "November 2026" };

function billing(day: string, cost: number): CostLine {
  return {
    source: "gcp_billing",
    provider: "gcp",
    billingAccountId: "01AB23-CD45EF-6789AB",
    billingPeriod: "2026-11",
    chargeDay: day,
    subAccountId: "analytics-prod",
    subAccountName: null,
    serviceName: "BigQuery",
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
    importId: "gcp_billing:x:2026-11",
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

const cfg = { rules: [], authoritative: {}, error: null };

test("bigquery_jobs lines leave every part of the cost view input unchanged", () => {
  store([billing("2026-11-03", 40), billing("2026-11-04", 12)]);
  const without = gatherCostViewInput(db, cfg, RANGE, NOW);
  const jobs = bigqueryJobsLines(
    [
      {
        charge_day: "2026-11-05",
        attribution: "dbt:model.shop.orders",
        attribution_kind: "dbt",
        pricing: "on_demand",
        bytes_billed: String(2 ** 41),
        slot_ms: "0",
      },
    ],
    "analytics-prod",
    "2026-11",
  ).lines;
  expect(jobs[0]?.source).toBe(BIGQUERY_JOBS_SOURCE);
  store(jobs);
  const withJobs = gatherCostViewInput(db, cfg, RANGE, NOW);
  expect(withJobs.lines).toEqual(without.lines);
  expect(withJobs.lastDays).toEqual(without.lastDays);
  expect(withJobs.knownCurrencies).toEqual(["EUR"]);
  expect(withJobs.excludedSources).toEqual(without.excludedSources);
  expect([...(withJobs.presentDays ?? [])].sort()).toEqual([...(without.presentDays ?? [])].sort());
  expect(withJobs.notes).toEqual(without.notes);
  expect(withJobs.empty).toBe(without.empty);
});

test("only attribution lines stored: the views are still empty", () => {
  store(
    bigqueryJobsLines(
      [
        {
          charge_day: "2026-11-05",
          attribution: "user:a@example.test",
          attribution_kind: "user",
          pricing: "on_demand",
          bytes_billed: "1",
          slot_ms: "0",
        },
      ],
      "analytics-prod",
      "2026-11",
    ).lines,
  );
  const input = gatherCostViewInput(db, cfg, RANGE, NOW);
  expect(input.empty).toBe(true);
  expect(input.lines).toEqual([]);
  expect(input.knownCurrencies).toEqual([]);
});

test("an authoritative gcp source does not list bigquery_jobs as excluded", () => {
  store([billing("2026-11-03", 40)]);
  store(
    bigqueryJobsLines(
      [
        {
          charge_day: "2026-11-05",
          attribution: "user:a@example.test",
          attribution_kind: "user",
          pricing: "on_demand",
          bytes_billed: "1",
          slot_ms: "0",
        },
      ],
      "analytics-prod",
      "2026-11",
    ).lines,
  );
  const input = gatherCostViewInput(
    db,
    { ...cfg, authoritative: { gcp: "gcp_billing" } },
    RANGE,
    NOW,
  );
  expect(input.excludedSources.map((e) => e.source)).not.toContain(BIGQUERY_JOBS_SOURCE);
});
