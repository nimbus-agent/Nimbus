// Phase 8 S5a-2: `readCostViewSpendForMonth`, the read-only capability Climatiq estimates carbon from. Granted only to
// `climatiq`, only with the config dir (so the owner's `[cost]` rules apply), and refused without one.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CostLine } from "../finops/cost-line.ts";
import { replaceCostLines } from "../finops/cost-line-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { buildCostSyncCapabilities } from "./cost-sync-capabilities.ts";

let db: Database;
let dir: string;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  dir = mkdtempSync(join(tmpdir(), "nimbus-spend-cap-"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function store(source: string, billedCost: number): void {
  const l: CostLine = {
    source,
    provider: "aws",
    billingAccountId: source,
    billingPeriod: "2026-11",
    chargeDay: "2026-11-03",
    subAccountId: null,
    subAccountName: null,
    serviceName: "EC2",
    serviceCategory: null,
    regionId: null,
    resourceId: null,
    resourceName: null,
    skuId: null,
    chargeCategory: "usage",
    billedCost,
    effectiveCost: billedCost,
    currency: "USD",
    tags: {},
    repo: null,
    workflow: null,
    model: null,
    importId: source,
  };
  replaceCostLines(
    db,
    { source, provider: "aws", billingAccountId: source, billingPeriod: "2026-11" },
    ["2026-11-03"],
    [l],
  );
}

const sum = (
  r: ReturnType<ReturnType<typeof buildCostSyncCapabilities>["readCostViewSpendForMonth"]>,
) => (r.ok ? r.rows.reduce((a, x) => a + x.amount, 0) : Number.NaN);

describe("readCostViewSpendForMonth (Phase 8 S5a-2)", () => {
  test("refused to every service but climatiq", () => {
    for (const id of ["flexera", "aws_billing", "cloud_carbon_footprint", "github"]) {
      expect(() =>
        buildCostSyncCapabilities(db, id, { configDir: dir }).readCostViewSpendForMonth("2026-11"),
      ).toThrow("not available");
    }
  });

  test("refused without a config dir: the owner's [cost] rules must apply", () => {
    expect(() =>
      buildCostSyncCapabilities(db, "climatiq").readCostViewSpendForMonth("2026-11"),
    ).toThrow("not available");
  });

  test("the owner's authoritative choice changes what is read", () => {
    store("aws_billing", 40);
    store("focus", 7);
    const caps = buildCostSyncCapabilities(db, "climatiq", { configDir: dir });
    writeFileSync(join(dir, "nimbus.toml"), '[cost]\nauthoritative = { aws = "aws_billing" }\n');
    expect(sum(caps.readCostViewSpendForMonth("2026-11"))).toBe(40);
    writeFileSync(join(dir, "nimbus.toml"), '[cost]\nauthoritative = { aws = "focus" }\n');
    expect(sum(caps.readCostViewSpendForMonth("2026-11"))).toBe(7);
  });

  test("a malformed [cost] fails closed with its error", () => {
    writeFileSync(join(dir, "nimbus.toml"), '[cost.climatiq]\nregion = "nowhere"\n');
    const r = buildCostSyncCapabilities(db, "climatiq", {
      configDir: dir,
    }).readCostViewSpendForMonth("2026-11");
    expect(r.ok).toBe(false);
  });
});
