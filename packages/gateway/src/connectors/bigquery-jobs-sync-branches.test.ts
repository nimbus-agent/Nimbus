// The bigquery_jobs sync's quieter paths: no credentials, a failed token mint, a refused write, and a scan that
// fails after BigQuery accepted the job (recorded for the back-off).
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import pino from "pino";

import type { NimbusCostBigqueryConfig } from "../config/cost-bigquery-toml.ts";
import {
  COST_SYNC_CURSOR_PREFIXES,
  decodeCostSyncCursor,
  encodeCostSyncCursor,
} from "../finops/cost-source-gaps.ts";
import { LocalIndex } from "../index/local-index.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { buildSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { SyncContext } from "../sync/types.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { createBigqueryJobsSyncable } from "./bigquery-jobs-sync.ts";

const NOW = Date.UTC(2026, 10, 20, 9);
const PREFIX = COST_SYNC_CURSOR_PREFIXES.bigquery_jobs;
const CFG: NimbusCostBigqueryConfig = {
  projects: ["analytics-prod"],
  region: "us",
  pricePerTib: 6.25,
  maxBytesBilled: 53_687_091_200,
};

let db: Database;
let vault: NimbusVault;
beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("gcp.auth_source", "gcloud");
  await vault.set("gcp.project_id", "run-proj");
});
afterEach(() => db.close());

function ctx(over: Partial<SyncContext> = {}): SyncContext {
  upsertSchedulerRegistration(db, "bigquery_jobs", 86_400_000, Date.now(), false);
  return {
    ...buildSyncCapabilities({ vault, db, depth: "full" }, "bigquery_jobs"),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter({
      bigquery_jobs: { requestsPerMinute: 100000, burstSize: 1000 },
    }),
    depth: "full",
    ...over,
  } as SyncContext;
}

/** A BigQuery whose first reply is accepted (a job id) but lacks the result columns: a scanned failure. */
const noColumns = (async () =>
  new Response(
    JSON.stringify({
      jobComplete: true,
      jobReference: { projectId: "run-proj", jobId: "j1", location: "US" },
      schema: { fields: [{ name: "charge_day" }] },
      totalRows: "0",
      rows: [],
    }),
    { status: 200 },
  )) as unknown as typeof import("./same-origin-fetch.ts").fetchSameOriginOnly;

const okEmpty = (async () =>
  new Response(
    JSON.stringify({
      jobComplete: true,
      jobReference: { projectId: "run-proj", jobId: "j1", location: "US" },
      schema: {
        fields: [
          "charge_day",
          "attribution",
          "attribution_kind",
          "pricing",
          "bytes_billed",
          "slot_ms",
        ].map((name) => ({ name })),
      },
      totalRows: "0",
      rows: [],
    }),
    { status: 200 },
  )) as unknown as typeof import("./same-origin-fetch.ts").fetchSameOriginOnly;

const earlier = encodeCostSyncCursor(PREFIX, {
  gaps: { "analytics-prod": "an earlier reason" },
  synced: {},
  pending: {},
});

test("no GCP credentials: nothing is read, and the earlier gap is kept", async () => {
  await vault.delete("gcp.auth_source");
  let calls = 0;
  const r = await createBigqueryJobsSyncable({
    bigquery: () => CFG,
    now: () => NOW,
    fetch: (async () => {
      calls += 1;
      return new Response("{}");
    }) as unknown as typeof okEmpty,
    mintAccessToken: async () => "tok",
  }).sync(ctx(), earlier);
  expect(calls).toBe(0);
  expect(decodeCostSyncCursor(PREFIX, r.cursor).gaps).toEqual({
    "analytics-prod": "an earlier reason",
  });
});

test("a failed token mint reads nothing and keeps the earlier gap", async () => {
  const r = await createBigqueryJobsSyncable({
    bigquery: () => CFG,
    now: () => NOW,
    fetch: okEmpty,
    mintAccessToken: async () => null,
  }).sync(ctx(), earlier);
  expect(decodeCostSyncCursor(PREFIX, r.cursor).gaps).toEqual({
    "analytics-prod": "an earlier reason",
  });
});

test("a refused write is retried: the month stays pending and nothing is written", async () => {
  const r = await createBigqueryJobsSyncable({
    bigquery: () => CFG,
    now: () => NOW,
    fetch: okEmpty,
    mintAccessToken: async () => "tok",
  }).sync(
    ctx({
      replaceCostLinesForMonth: () => {
        throw new Error("refused");
      },
    }),
    null,
  );
  const cur = decodeCostSyncCursor(PREFIX, r.cursor);
  // The month stays pending (a retry), and no line was written.
  expect(cur.pending["analytics-prod"]).toContain("2026-11");
  expect(r.itemsUpserted).toBe(0);
});

test("a scan that fails after BigQuery accepted it is recorded for the back-off", async () => {
  const r = await createBigqueryJobsSyncable({
    bigquery: () => CFG,
    now: () => NOW,
    fetch: noColumns,
    mintAccessToken: async () => "tok",
  }).sync(ctx(), null);
  const cur = decodeCostSyncCursor(PREFIX, r.cursor);
  expect(Object.keys(cur.failedScan?.["analytics-prod"] ?? {}).length).toBeGreaterThan(0);
  expect(cur.gaps["analytics-prod"]).toContain("without the columns the sync reads");
});
