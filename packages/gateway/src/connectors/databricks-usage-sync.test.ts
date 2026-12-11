// The Databricks usage sync over the REAL capabilities, store and index; only the Statement Execution API is scripted.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import pino from "pino";

import type { NimbusCostDatabricksConfig } from "../config/cost-databricks-toml.ts";
import { readCostLines } from "../finops/cost-line-store.ts";
import { COST_SYNC_CURSOR_PREFIXES, decodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import { DBX_USAGE_COLUMNS } from "../finops/databricks-usage-lines.ts";
import { LocalIndex } from "../index/local-index.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { buildSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { SyncContext } from "../sync/types.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  createDatabricksUsageSyncable,
  DATABRICKS_USAGE_GAPS,
  databricksUsageSql,
} from "./databricks-usage-sync.ts";

const NOW = Date.UTC(2026, 10, 20, 9);
const DAY = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.databricks_usage;
const HOST = "dbc-1.cloud.databricks.com";
const CFG: NimbusCostDatabricksConfig = { warehouseId: "0123456789abcdef" };
const ALL = { fromDay: "2000-01-01", toDay: "2100-01-01", sources: ["databricks_usage"] };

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

type Posted = { url: string; body: Record<string, unknown> };

/** Databricks answering every statement with `rows` (a cell "DAY" becomes the 3rd of the bound month), or `status`. */
function databricks(answer: () => { status?: number; rows?: (string | null)[][]; body?: unknown }) {
  const posted: Posted[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    posted.push({ url, body });
    const a = answer();
    if (a.status !== undefined && a.status !== 200) {
      return new Response(JSON.stringify(a.body ?? {}), { status: a.status });
    }
    if (a.body !== undefined) return new Response(JSON.stringify(a.body), { status: 200 });
    const from = String((body["parameters"] as { value: string }[])[0]?.value ?? "");
    const rows = (a.rows ?? []).map((r) =>
      r.map((v) => (v === "DAY" ? `${from.slice(0, 7)}-03` : v)),
    );
    return new Response(
      JSON.stringify({
        statement_id: "01ef-a",
        status: { state: "SUCCEEDED" },
        manifest: {
          schema: { columns: DBX_USAGE_COLUMNS.map((name) => ({ name })) },
          total_row_count: rows.length,
          total_chunk_count: rows.length === 0 ? 0 : 1,
        },
        ...(rows.length === 0 ? {} : { result: { data_array: rows } }),
      }),
      { status: 200 },
    );
  };
  return { fetch, posted };
}

const sync = (
  f: ReturnType<typeof databricks>["fetch"],
  cfg: NimbusCostDatabricksConfig | null = CFG,
) =>
  createDatabricksUsageSyncable({
    databricks: () => cfg,
    now: () => NOW,
    fetch: f,
    sleep: async () => {},
  });

describe("databricksUsageSql", () => {
  test("DBUs from system.billing.usage, one list price per usage row, keys in order, no partial estimate", () => {
    const sql = databricksUsageSql();
    expect(sql).toContain("FROM system.billing.usage");
    expect(sql).toContain("usage_date >= :from_date AND usage_date < :to_date");
    expect(sql).toContain("usage_unit = 'DBU'");
    expect(sql).toContain("LEFT JOIN system.billing.list_prices lp");
    expect(sql).toContain("lp.usage_unit = u.usage_unit");
    expect(sql).toContain("u.usage_start_time >= lp.price_start_time");
    expect(sql).toContain("(lp.price_end_time IS NULL OR u.usage_start_time < lp.price_end_time)");
    expect(sql).toContain(
      "QUALIFY ROW_NUMBER() OVER (PARTITION BY u.usage_date, u.rid ORDER BY lp.price_start_time DESC) = 1",
    );
    expect(sql).toContain("TRY_CAST(lp.pricing.effective_list.default AS DECIMAL(38, 18))");
    expect(sql).toContain("HAVING SUM(usage_quantity) > 0");
    expect(sql).toContain("COALESCE(CAST(workspace_id AS STRING), '')");
    expect(sql).toContain("try_element_at(custom_tags, 'dbt_node_id')");
    expect(sql).not.toContain("notebook_path");
    expect(sql).not.toContain("job_name");
    expect(sql).not.toMatch(/:from\b|:to\b/);
    const order = ["'dbt:'", "'airflow:'", "'job:'", "'notebook:'", "'warehouse:'", "'user:'"].map(
      (k) => sql.indexOf(k),
    );
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe("the Databricks usage sync", () => {
  test("nothing is read until a warehouse id is set", async () => {
    const d = databricks(() => ({ rows: [] }));
    await sync(d.fetch, { warehouseId: null }).sync(ctx(), null);
    await sync(d.fetch, null).sync(ctx(), null);
    expect(d.posted).toEqual([]);
  });

  test("each month is written whole under the normalised host, on the configured warehouse", async () => {
    const d = databricks(() => ({
      rows: [
        ["DAY", "123", "job:42", "job", "JOBS", "2.5", "0.375"],
        ["DAY", "123", "user:ana@example.test", "user", "SQL", "1", null],
      ],
    }));
    const r = await sync(d.fetch).sync(ctx(), null);
    expect(d.posted[0]?.url).toBe(`https://${HOST}/api/2.0/sql/statements`);
    expect(d.posted[0]?.body).toMatchObject({ warehouse_id: "0123456789abcdef" });
    const lines = readCostLines(db, ALL);
    expect(lines).toHaveLength(2 * d.posted.length);
    expect(lines.every((l) => l.billingAccountId === HOST && !l.priced)).toBe(true);
    expect(r.itemsUpserted).toBe(lines.length);
    const nov = d.posted.find(
      (p) => (p.body["parameters"] as { value: string }[])[0]?.value === "2026-11-01",
    );
    expect((nov?.body["parameters"] as { value: string }[] | undefined)?.[1]?.value).toBe(
      "2026-11-20",
    );
  });

  test("a FAILED grant error names the grants; nothing is written", async () => {
    const d = databricks(() => ({
      body: {
        statement_id: "01ef-a",
        status: { state: "FAILED", error: { error_code: "PERMISSION_DENIED" } },
      },
    }));
    const r = await sync(d.fetch).sync(ctx(), null);
    // The grant hint, then the day of the next (warehouse-time-using) attempt.
    expect(decodeCostSyncCursor(PREFIX, r.cursor).gaps[HOST]).toStartWith(
      `${DATABRICKS_USAGE_GAPS.failed("PERMISSION_DENIED")}; the next statement`,
    );
    expect(DATABRICKS_USAGE_GAPS.failed("PERMISSION_DENIED")).toContain("system.billing");
    expect(readCostLines(db, ALL)).toEqual([]);
  });

  test("a refused host makes no request; its gap is keyed `databricks` and never holds the stored value", async () => {
    await vault.set("databricks.host", "https://user:dapi-leak@dbc-1.cloud.databricks.com");
    const d = databricks(() => ({ rows: [] }));
    const r = await sync(d.fetch).sync(ctx(), null);
    expect(d.posted).toEqual([]);
    const gaps = decodeCostSyncCursor(PREFIX, r.cursor).gaps;
    expect(gaps).toEqual({ databricks: DATABRICKS_USAGE_GAPS.badHost });
    expect(JSON.stringify(decodeCostSyncCursor(PREFIX, r.cursor))).not.toContain("dapi");
  });

  test("an unreadable row leaves its month unwritten; the token is in no cursor", async () => {
    const d = databricks(() => ({ rows: [["DAY", "1", "x", "cluster", "S", "1", null]] }));
    const r = await sync(d.fetch).sync(ctx(), null);
    expect(readCostLines(db, ALL)).toEqual([]);
    expect(JSON.stringify(decodeCostSyncCursor(PREFIX, r.cursor))).not.toContain("dapi-secret");
    expect(JSON.stringify(decodeCostSyncCursor(PREFIX, r.cursor).gaps)).toContain(
      "could not be read",
    );
  });
});
