import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { CURRENT_SCHEMA_VERSION } from "../../../src/index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../../src/index/migrations/runner.ts";
import { dispatchMetricsRpc } from "../../../src/ipc/metrics-rpc.ts";
import type { DoraMetricsResult } from "../../../src/metrics/dora.ts";
import {
  FIXTURE_NOW_MS,
  seedPaymentServiceFixture,
} from "../../fixtures/dora/payment-service/seed.ts";

const TARGET_SCHEMA_VERSION = CURRENT_SCHEMA_VERSION;

describe("nimbus metrics dora (e2e, in-process)", () => {
  test("returns the four-metric envelope for a configured service", async () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, TARGET_SCHEMA_VERSION);
    const { config } = await seedPaymentServiceFixture(db);

    const out = await dispatchMetricsRpc(
      "metrics.dora",
      { service: "payment-service", since: "30d" },
      {
        db,
        loadConfig: () => new Map([[config.serviceId, config]]),
        nowMs: () => FIXTURE_NOW_MS,
      },
    );

    if (out.kind !== "hit") throw new Error("expected hit");
    const result: DoraMetricsResult = out.value;

    expect(result.service).toBe("payment-service");
    expect(result.since_ms).toBe(30 * 86_400_000);
    expect(Object.keys(result.metrics).sort((a, b) => a.localeCompare(b))).toEqual([
      "change_failure_rate",
      "deployment_frequency",
      "lead_time_for_changes",
      "mttr",
    ]);
    expect(result.metrics.deployment_frequency.unit).toBe("deploys_per_day");
    expect(result.metrics.lead_time_for_changes.unit).toBe("seconds_median");
    expect(result.metrics.change_failure_rate.unit).toBe("ratio");
    expect(result.metrics.mttr.unit).toBe("seconds_median");
    expect(result.metrics.deployment_frequency.sample).toBe(13);
    expect(result.metrics.mttr.sample).toBe(4);
    expect(result.metrics.deployment_frequency.value).not.toBeNull();

    db.close();
  });

  // P2-22: an id in neither [metrics.dora.<id>] nor [ci.service.<id>] used to answer a null envelope
  // (F24b) that read like a real result for a typo'd id. It is now refused, naming the known ids.
  test("refuses a service that is not configured, naming the configured ids", async () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, TARGET_SCHEMA_VERSION);

    await expect(
      dispatchMetricsRpc(
        "metrics.dora",
        { service: "unknown-svc", since: "30d" },
        { db, loadConfig: () => new Map(), nowMs: () => FIXTURE_NOW_MS },
      ),
    ).rejects.toThrow(/unknown service "unknown-svc"/);
    db.close();
  });
});
