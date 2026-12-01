import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { DEFAULT_COST_BIGQUERY_CONFIG } from "../config/cost-bigquery-toml.ts";
import { bigqueryJobsLines } from "../finops/bigquery-jobs-lines.ts";
import type { CostLine } from "../finops/cost-line.ts";
import { replaceCostLines } from "../finops/cost-line-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { costWhyAttribution } from "./cost-why-attribution.ts";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => db.close());

const RANGE = { fromDay: "2026-11-07", toDay: "2026-11-20", label: "last 14 days" };
const TIB = 2 ** 40;

function bill(project: string | null, service = "BigQuery", day = "2026-11-10"): CostLine {
  return {
    source: "gcp_billing",
    provider: "gcp",
    billingAccountId: "acct",
    billingPeriod: "2026-11",
    chargeDay: day,
    subAccountId: project,
    subAccountName: null,
    serviceName: service,
    serviceCategory: null,
    regionId: null,
    resourceId: null,
    resourceName: null,
    skuId: null,
    chargeCategory: "usage",
    billedCost: 10,
    effectiveCost: 10,
    currency: "USD",
    tags: {},
    repo: null,
    workflow: null,
    model: null,
    importId: "gcp_billing:acct:2026-11",
  };
}

function storeJobs(project: string, rows: [string, string, number][]): void {
  const lines = bigqueryJobsLines(
    rows.map(([attribution, attribution_kind, tib]) => ({
      charge_day: "2026-11-10",
      attribution,
      attribution_kind,
      pricing: "on_demand",
      bytes_billed: String(tib * TIB),
      slot_ms: "0",
    })),
    project,
    "2026-11",
  ).lines;
  replaceCostLines(
    db,
    {
      source: "bigquery_jobs",
      provider: "gcp",
      billingAccountId: project,
      billingPeriod: "2026-11",
    },
    ["2026-11-10"],
    lines,
  );
}

// A [[cost.rule]] puts every GCP BigQuery line under the service "warehouse" (a cost-why target is a rule output).
const RULES = [{ index: 1, match: { provider: "gcp" }, set: { service: "warehouse" } }];
const target = { kind: "service" as const, name: "warehouse" };
const cfg = (projects: string[]) => ({ ...DEFAULT_COST_BIGQUERY_CONFIG, projects });
const run = (lines: CostLine[], projects: string[]) =>
  costWhyAttribution(db, { lines, rules: RULES, target, range: RANGE, bigquery: cfg(projects) });

describe("costWhyAttribution", () => {
  test("no BigQuery cost for the target in the range: no block", () => {
    expect(run([bill("analytics-prod", "Compute Engine")], ["analytics-prod"])).toEqual([]);
    expect(run([bill("analytics-prod", "BigQuery", "2026-11-01")], ["analytics-prod"])).toEqual([]);
  });

  test("scoped to the target's GCP projects: another project's queries are never attributed to it", () => {
    storeJobs("analytics-prod", [["dbt:model.a", "dbt", 3]]);
    storeJobs("other-proj", [["user:x@example.test", "user", 9]]);
    const text = run([bill("analytics-prod")], ["analytics-prod", "other-proj"]).join("\n");
    expect(text).toContain("BigQuery queries in analytics-prod (");
    expect(text).toContain("dbt:model.a");
    expect(text).not.toContain("x@example.test");
  });

  test("billing lines without a project: every configured project is read; one with no jobs is a gap", () => {
    storeJobs("analytics-prod", [["dbt:model.a", "dbt", 1]]);
    expect(run([bill(null)], ["analytics-prod", "other-proj"])).toEqual([
      expect.stringContaining("BigQuery queries in analytics-prod ("),
      expect.stringContaining("1 TiB"),
      expect.stringContaining("dbt:model.a"),
      "Gap: no BigQuery jobs read for other-proj in region us (check [cost.bigquery] region)",
    ]);
  });

  test("the gaps: nothing configured, a project not listed, and a listed project with no jobs read", () => {
    expect(run([bill("analytics-prod")], [])).toEqual([
      "Gap: this BigQuery cost is not attributed; set [cost.bigquery] projects to read which dbt model, Airflow task or user ran its queries",
    ]);
    storeJobs("analytics-prod", [["dbt:model.a", "dbt", 1]]);
    const text = run([bill("analytics-prod"), bill("billing-only")], ["analytics-prod"]).join("\n");
    expect(text).toContain(
      "Gap: billing-only is not in [cost.bigquery] projects; its queries are not attributed",
    );
    const empty = run([bill("quiet-proj")], ["quiet-proj"]);
    expect(empty).toEqual([
      "Gap: no BigQuery jobs read for quiet-proj in region us (check [cost.bigquery] region)",
    ]);
  });
});
