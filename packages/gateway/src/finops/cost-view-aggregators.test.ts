// Phase 8 S5a-4: cost platforms (Vantage, CloudHealth, Flexera One) aggregate the same cloud bills Nimbus reads
// directly, so for one provider a platform's lines are never added to a raw source's, nor to another platform's.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { LocalIndex } from "../index/local-index.ts";
import type { CostLine } from "./cost-line.ts";
import { replaceCostLines } from "./cost-line-store.ts";
import { AGGREGATOR_SOURCES, gatherCostViewInput } from "./cost-view-input.ts";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => db.close());

const NOW = Date.UTC(2026, 10, 20, 9);
const RANGE = { fromDay: "2026-11-01", toDay: "2026-11-30", label: "November 2026" };

function line(source: string, cost: number, provider = "aws"): CostLine {
  return {
    source,
    provider,
    billingAccountId: source,
    billingPeriod: "2026-11",
    chargeDay: "2026-11-05",
    subAccountId: "123456789012",
    subAccountName: null,
    serviceName: "EC2",
    serviceCategory: null,
    regionId: null,
    resourceId: null,
    resourceName: null,
    skuId: null,
    chargeCategory: "usage",
    billedCost: cost,
    effectiveCost: null,
    currency: "USD",
    tags: {},
    repo: null,
    workflow: null,
    model: null,
    importId: `${source}:x:2026-11`,
  };
}

function store(l: CostLine): void {
  replaceCostLines(
    db,
    {
      source: l.source,
      provider: l.provider,
      billingAccountId: l.billingAccountId,
      billingPeriod: l.billingPeriod,
    },
    [l.chargeDay],
    [l],
  );
}

function view(authoritative: Record<string, string> = {}) {
  const v = gatherCostViewInput(db, { rules: [], authoritative, error: null }, RANGE, NOW);
  return {
    sources: [...new Set(v.lines.map((l) => l.source))].sort(),
    excluded: v.excludedSources.map((e) => [e.source, e.reason]),
  };
}

const ANOTHER = (kept: string) =>
  `another cost platform (${kept}) already reports this provider (set [cost] authoritative to choose)`;
const RAW = "raw cost lines exist for this provider (set [cost] authoritative to choose)";

describe("the aggregator overlap rule (Phase 8 S5a-4)", () => {
  test("the aggregator set, in precedence order", () => {
    expect([...AGGREGATOR_SOURCES]).toEqual(["vantage", "cloudhealth", "flexera"]);
  });

  test("a raw cloud sync and an aggregator: the aggregator is excluded", () => {
    store(line("aws_billing", 10));
    store(line("cloudhealth", 11));
    expect(view()).toEqual({ sources: ["aws_billing"], excluded: [["cloudhealth", RAW]] });
  });

  test("a FOCUS import and an aggregator: the aggregator is excluded", () => {
    store(line("focus", 10));
    store(line("flexera", 11));
    expect(view()).toEqual({ sources: ["focus"], excluded: [["flexera", RAW]] });
  });

  test("a raw source and two aggregators: both aggregators are excluded, sorted", () => {
    store(line("gcp_billing", 10, "gcp"));
    store(line("flexera", 11, "gcp"));
    store(line("cloudhealth", 12, "gcp"));
    expect(view()).toEqual({
      sources: ["gcp_billing"],
      excluded: [
        ["cloudhealth", RAW],
        ["flexera", RAW],
      ],
    });
  });

  test("CloudHealth and Flexera only: CloudHealth is kept and Flexera named", () => {
    store(line("cloudhealth", 10));
    store(line("flexera", 11));
    expect(view()).toEqual({
      sources: ["cloudhealth"],
      excluded: [["flexera", ANOTHER("cloudhealth")]],
    });
  });

  test("Vantage and CloudHealth: Vantage is kept", () => {
    store(line("vantage", 10));
    store(line("cloudhealth", 11));
    expect(view()).toEqual({
      sources: ["vantage"],
      excluded: [["cloudhealth", ANOTHER("vantage")]],
    });
  });

  test("[cost] authoritative names flexera: only Flexera stays", () => {
    store(line("aws_billing", 10));
    store(line("cloudhealth", 11));
    store(line("flexera", 12));
    const v = view({ aws: "flexera" });
    expect(v.sources).toEqual(["flexera"]);
    expect(v.excluded.map(([s]) => s)).toEqual(["aws_billing", "cloudhealth"]);
  });

  test("one aggregator alone is kept with no exclusion; providers are judged separately", () => {
    store(line("flexera", 10, "azure"));
    store(line("cloudhealth", 11, "aws"));
    expect(view()).toEqual({ sources: ["cloudhealth", "flexera"], excluded: [] });
  });
});
