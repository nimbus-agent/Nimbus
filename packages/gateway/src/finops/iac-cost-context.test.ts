import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { PlanResource } from "../connectors/connector-writes/iac-plan-preview.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import type { CostLine } from "./cost-line.ts";
import { replaceCostLines } from "./cost-line-store.ts";
import { iacCostContext as context } from "./iac-cost-context.ts";

const VIEW = { rules: [], authoritative: {}, error: null };
const iacCostContext = (d: Database, res: readonly PlanResource[], now: number) =>
  context(d, res, now, VIEW);

// 2026-12-01T12:00Z: the window is the 30 whole UTC days 2026-11-01 .. 2026-11-30.
const NOW = Date.UTC(2026, 11, 1, 12);
const SUFFIX = " — history only, not this plan's cost";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
});
afterEach(() => db.close());

function seed(
  provider: string,
  serviceName: string,
  days: readonly string[],
  amount: number,
  currency = "USD",
  source = "focus",
): void {
  const byPeriod = new Map<string, string[]>();
  for (const d of days) {
    const p = d.slice(0, 7);
    byPeriod.set(p, [...(byPeriod.get(p) ?? []), d]);
  }
  for (const [period, ds] of byPeriod) {
    const key = {
      source,
      provider,
      billingAccountId: `${provider}-${currency}-${serviceName}`,
      billingPeriod: period,
    };
    const lines: CostLine[] = ds.map((chargeDay) => ({
      ...key,
      chargeDay,
      subAccountId: null,
      subAccountName: null,
      serviceName,
      serviceCategory: null,
      regionId: null,
      resourceId: null,
      resourceName: null,
      skuId: null,
      chargeCategory: "usage",
      billedCost: amount,
      effectiveCost: null,
      currency,
      tags: {},
      repo: null,
      workflow: null,
      model: null,
      importId: "imp",
      consumedQuantity: null,
      consumedUnit: null,
      priced: true,
    }));
    replaceCostLines(db, key, ds, lines);
  }
}

const NOVEMBER = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")}`);
const AWS = "registry.terraform.io/hashicorp/aws";
const r = (type: string, action: PlanResource["action"]): PlanResource => ({
  type,
  providerName: AWS,
  action,
});

describe("iacCostContext", () => {
  test("no resources is no field", () => {
    expect(iacCostContext(db, [], NOW)).toBeUndefined();
  });

  test("a service with history shows its average daily spend", () => {
    seed("aws", "Amazon Elastic Compute Cloud", NOVEMBER, 41);
    expect(
      iacCostContext(
        db,
        [r("aws_instance", "create"), r("aws_instance", "create"), r("aws_ebs_volume", "create")],
        NOW,
      ),
    ).toBe(
      `EC2 (3 created): your spend averages 41.00 USD/day over 30 days with cost data${SUFFIX}`,
    );
  });

  test("a mapped service with no lines says no history, never 0", () => {
    const text = iacCostContext(db, [r("aws_db_instance", "replace")], NOW);
    expect(text).toBe(`RDS (1 replaced): no history${SUFFIX}`);
  });

  test("unmapped types are de-duplicated and have no number", () => {
    expect(
      iacCostContext(
        db,
        [r("random_id", "create"), r("random_id", "create"), r("random_id", "delete")],
        NOW,
      ),
    ).toBe(`unmapped: random_id (no history)${SUFFIX}`);
  });

  test("destroy-only and update parts, in order of first appearance", () => {
    seed("aws", "AmazonS3", NOVEMBER, 3);
    expect(
      iacCostContext(
        db,
        [r("aws_s3_bucket", "delete"), r("aws_s3_bucket", "delete"), r("aws_instance", "update")],
        NOW,
      ),
    ).toBe(
      `S3 (2 destroyed): your spend averages 3.00 USD/day over 30 days with cost data; EC2 (1 updated): no history${SUFFIX}`,
    );
  });

  test("service names match case-insensitively and only for the same provider", () => {
    seed("aws", "amazon relational database service", NOVEMBER, 6);
    seed("azure", "Amazon Elastic Compute Cloud", NOVEMBER, 99);
    expect(iacCostContext(db, [r("aws_db_instance", "create")], NOW)).toContain("6.00 USD/day");
    expect(iacCostContext(db, [r("aws_instance", "create")], NOW)).toContain("no history");
  });

  test("lines outside the 30-day window are ignored", () => {
    seed("aws", "AWS Lambda", ["2026-10-01", "2026-12-01"], 500);
    expect(iacCostContext(db, [r("aws_lambda_function", "create")], NOW)).toContain("no history");
  });

  test("several currencies are each shown, by currency code", () => {
    seed("aws", "Amazon DynamoDB", NOVEMBER, 3, "USD");
    seed("aws", "AmazonDynamoDB", NOVEMBER.slice(0, 15), 6, "EUR");
    expect(iacCostContext(db, [r("aws_dynamodb_table", "create")], NOW)).toContain(
      "3.00 EUR/day, 3.00 USD/day",
    );
  });

  test("a short history is averaged over its own days, and says how many", () => {
    seed("aws", "Amazon Elastic Compute Cloud", ["2026-11-28", "2026-11-29", "2026-11-30"], 300);
    expect(iacCostContext(db, [r("aws_instance", "create")], NOW)).toBe(
      `EC2 (1 created): your spend averages 300.00 USD/day over 3 days with cost data${SUFFIX}`,
    );
  });

  test("a FOCUS import overlapping a cloud billing sync is not counted twice", () => {
    seed("aws", "Amazon Elastic Compute Cloud", NOVEMBER, 41, "USD", "focus");
    seed("aws", "Amazon Elastic Compute Cloud", NOVEMBER, 41, "USD", "aws_billing");
    expect(iacCostContext(db, [r("aws_instance", "create")], NOW)).toContain(
      "averages 41.00 USD/day",
    );
  });

  test("a net-zero or negative total never reads as a price", () => {
    seed("aws", "AWS Lambda", NOVEMBER, -2);
    expect(iacCostContext(db, [r("aws_lambda_function", "create")], NOW)).toContain(
      "Lambda (1 created): under 0.01 USD/day net of credits",
    );
  });

  test("the unmapped list is capped at 10 with a count of the rest", () => {
    const many = Array.from({ length: 13 }, (_, i) => r(`custom_thing_${String(i)}`, "create"));
    const text = iacCostContext(db, many, NOW) ?? "";
    expect(text).toContain("custom_thing_9 +3 more (no history)");
    expect(text).not.toContain("custom_thing_10");
  });

  test("exactly half a cent a day is also not printed as a price", () => {
    seed("aws", "AWS Lambda", ["2026-11-30"], 0.005);
    expect(iacCostContext(db, [r("aws_lambda_function", "create")], NOW)).toContain(
      "under 0.01 USD/day net of credits",
    );
  });
});
