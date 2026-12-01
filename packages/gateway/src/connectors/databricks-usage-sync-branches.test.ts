// The Databricks usage sync's edge branches over the REAL capabilities, store and index; only Databricks is scripted.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import pino from "pino";

import type { NimbusCostDatabricksConfig } from "../config/cost-databricks-toml.ts";
import { readCostLines } from "../finops/cost-line-store.ts";
import {
  COST_SYNC_CURSOR_PREFIXES,
  decodeCostSyncCursor,
  encodeCostSyncCursor,
} from "../finops/cost-source-gaps.ts";
import { DBX_USAGE_COLUMNS } from "../finops/databricks-usage-lines.ts";
import { LocalIndex } from "../index/local-index.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { buildSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { SyncContext } from "../sync/types.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { createDatabricksUsageSyncable, DATABRICKS_USAGE_GAPS } from "./databricks-usage-sync.ts";

const NOW = Date.UTC(2026, 10, 20, 9);
const DAY = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.databricks_usage;
const HOST = "dbc-1.cloud.databricks.com";
const CFG: NimbusCostDatabricksConfig = { warehouseId: "0123456789abcdef" };

let db: Database;
let vault: NimbusVault;
beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("databricks.host", `https://${HOST}/`);
  await vault.set("databricks.token", "dapi-secret");
});
afterEach(() => db.close());

/** A fresh limiter per context, so a 429 penalty in one test never delays another. */
function ctx(): SyncContext {
  upsertSchedulerRegistration(db, "databricks_usage", DAY, Date.now(), false);
  return {
    ...buildSyncCapabilities({ vault, db, depth: "full" }, "databricks_usage"),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter({
      databricks_usage: { requestsPerMinute: 100000, burstSize: 1000 },
    }),
    depth: "full",
  } as SyncContext;
}

type Posted = { url: string; month: string };

/** Databricks answering every request with `answer(i)` (the i-th request); a factory may throw. */
function databricks(answer: (i: number) => Response) {
  const posted: Posted[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const params = body["parameters"] as { value: string }[] | undefined;
    posted.push({ url, month: String(params?.[0]?.value ?? "").slice(0, 7) });
    return answer(posted.length - 1);
  };
  return { fetch, posted };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });
const rowsOf = (rows: (string | null)[][]): Response =>
  json({
    statement_id: "01ef-a",
    status: { state: "SUCCEEDED" },
    manifest: {
      schema: { columns: DBX_USAGE_COLUMNS.map((name) => ({ name })) },
      total_row_count: rows.length,
      total_chunk_count: rows.length === 0 ? 0 : 1,
    },
    ...(rows.length === 0 ? {} : { result: { data_array: rows } }),
  });

const sync = (f: ReturnType<typeof databricks>["fetch"], now = NOW) =>
  createDatabricksUsageSyncable({
    databricks: () => CFG,
    now: () => now,
    fetch: f,
    sleep: async () => {},
  });

const lines = () =>
  readCostLines(db, { fromDay: "2000-01-01", toDay: "2100-01-01", sources: ["databricks_usage"] });

describe("the Databricks usage sync: before any request", () => {
  test("no warehouse keeps the given cursor as it is", async () => {
    const d = databricks(() => rowsOf([]));
    const cursor = encodeCostSyncCursor(PREFIX, { gaps: {}, synced: { [HOST]: "x" }, pending: {} });
    const r = await createDatabricksUsageSyncable({
      databricks: () => ({ warehouseId: null }),
      fetch: d.fetch,
    }).sync(ctx(), cursor);
    expect(r.cursor).toBe(cursor);
    expect(d.posted).toEqual([]);
  });

  test("a missing or blank host or token reads nothing", async () => {
    for (const [k, value] of [
      ["host", null],
      ["host", "   "],
      ["token", null],
      ["token", "  "],
    ] as const) {
      if (value === null) await vault.delete(`databricks.${k}`);
      else await vault.set(`databricks.${k}`, value);
      const d = databricks(() => rowsOf([]));
      const r = await sync(d.fetch).sync(ctx(), null);
      expect(d.posted).toEqual([]);
      expect(decodeCostSyncCursor(PREFIX, r.cursor)).toEqual({ gaps: {}, synced: {}, pending: {} });
      await vault.set(`databricks.${k}`, k === "host" ? `https://${HOST}/` : "dapi-secret");
    }
  });

  test("a month whose statement failed today waits for its next day, and the failed day is kept", async () => {
    const prev = encodeCostSyncCursor(PREFIX, {
      gaps: {},
      synced: { [HOST]: "2026-11-19" },
      pending: {},
      failedScan: { [HOST]: { "2026-11": "2026-11-20" } },
    });
    const d = databricks(() => rowsOf([]));
    const r = await sync(d.fetch).sync(ctx(), prev);
    expect(d.posted).toEqual([]);
    const cur = decodeCostSyncCursor(PREFIX, r.cursor);
    expect(cur.gaps[HOST]).toBe(
      "the 2026-11 usage statement failed on 2026-11-20; the next one runs on 2026-11-21",
    );
    expect(cur.failedScan).toEqual({ [HOST]: { "2026-11": "2026-11-20" } });
  });

  test("on the 1st the current month has no closed day and is not read; the previous month is", async () => {
    const d = databricks(() => rowsOf([]));
    const r = await sync(d.fetch, Date.UTC(2026, 10, 1, 9)).sync(ctx(), null);
    expect(d.posted.map((p) => p.month)).toEqual(["2026-10"]);
    expect(decodeCostSyncCursor(PREFIX, r.cursor).gaps).toEqual({});
  });
});

describe("the Databricks usage sync: statement outcomes", () => {
  test("a refusal before Databricks accepted the statement is an unscanned gap", async () => {
    const d = databricks(() => json({}, 401));
    const r = await sync(d.fetch).sync(ctx(), null);
    const cur = decodeCostSyncCursor(PREFIX, r.cursor);
    expect(cur.gaps[HOST]).toBe(DATABRICKS_USAGE_GAPS.access);
    expect(cur.failedScan).toBeUndefined();
    expect(d.posted).toHaveLength(1);

    const missing = databricks(() => json({}, 404));
    const r404 = await sync(missing.fetch).sync(ctx(), null);
    expect(decodeCostSyncCursor(PREFIX, r404.cursor).gaps[HOST]).toBe(
      "Databricks answered the usage statement with HTTP 404",
    );
  });

  test("a non-grant failure names its code without the grant hint and waits for the next day", async () => {
    const d = databricks(() =>
      json({
        statement_id: "01ef-a",
        status: { state: "FAILED", error: { error_code: "INTERNAL_ERROR" } },
      }),
    );
    const r = await sync(d.fetch).sync(ctx(), null);
    const cur = decodeCostSyncCursor(PREFIX, r.cursor);
    expect(DATABRICKS_USAGE_GAPS.failed("INTERNAL_ERROR")).toBe(
      "the usage statement ended INTERNAL_ERROR",
    );
    expect(cur.gaps[HOST]).toStartWith("the usage statement ended INTERNAL_ERROR; the next");
    expect(cur.failedScan?.[HOST]?.["2026-11"]).toBe("2026-11-20");
  });

  test("a request that fails after the statement started is a scanned gap naming the next day", async () => {
    const d = databricks((i) => {
      if (i % 2 === 0) return json({ statement_id: "01ef-a", status: { state: "RUNNING" } });
      throw new Error("reset");
    });
    const r = await sync(d.fetch).sync(ctx(), null);
    const cur = decodeCostSyncCursor(PREFIX, r.cursor);
    expect(cur.gaps[HOST]).toStartWith("a Databricks request failed after the 2026-1");
    expect(cur.gaps[HOST]).toContain("runs on 2026-11-2");
    expect(cur.failedScan?.[HOST]?.["2026-11"]).toBe("2026-11-20");
    expect(lines()).toEqual([]);
  });

  test("several unreadable rows are counted in the plural", async () => {
    const bad = ["2026-11-03", "1", "x", "cluster", "S", "1", null];
    const d = databricks(() => rowsOf([bad, bad]));
    const r = await sync(d.fetch).sync(ctx(), null);
    expect(JSON.stringify(decodeCostSyncCursor(PREFIX, r.cursor).gaps)).toContain(
      "2 rows of the 2026-11 usage result could not be read",
    );
  });

  test("a refused write (Error or not) is a retry; the month stays pending and nothing is written", async () => {
    for (const thrown of [new TypeError("refused"), "refused"]) {
      const d = databricks(() => rowsOf([["2026-11-03", "1", "job:42", "job", "JOBS", "2", null]]));
      const c = {
        ...ctx(),
        replaceCostLinesForMonth: () => {
          throw thrown;
        },
      } as SyncContext;
      const r = await sync(d.fetch).sync(c, null);
      const cur = decodeCostSyncCursor(PREFIX, r.cursor);
      expect(cur.pending[HOST]).toContain("2026-11");
      expect(cur.failedScan).toBeUndefined();
      expect(r.itemsUpserted).toBe(0);
    }
    expect(lines()).toEqual([]);
  });
});

describe("the Databricks usage sync: default seams", () => {
  test("without injected fetch and clock it uses the same-origin global fetch and the real clock", async () => {
    const original = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return rowsOf([]);
    }) as typeof fetch;
    try {
      const r = await createDatabricksUsageSyncable({ databricks: () => CFG }).sync(ctx(), null);
      expect(urls.length).toBeGreaterThan(0);
      expect(urls.every((u) => u === `https://${HOST}/api/2.0/sql/statements`)).toBe(true);
      expect(decodeCostSyncCursor(PREFIX, r.cursor).gaps).toEqual({});
    } finally {
      globalThis.fetch = original;
    }
  });
});
