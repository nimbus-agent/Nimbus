// The Snowflake usage sync over the REAL capabilities, store and index; only Snowflake's SQL API is scripted.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import pino from "pino";

import type { NimbusCostSnowflakeConfig } from "../config/cost-snowflake-toml.ts";
import { readCostLines } from "../finops/cost-line-store.ts";
import { COST_SYNC_CURSOR_PREFIXES, decodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import { SF_USAGE_COLUMNS } from "../finops/snowflake-usage-lines.ts";
import { LocalIndex } from "../index/local-index.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { buildSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { SyncContext } from "../sync/types.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  createSnowflakeUsageSyncable,
  SNOWFLAKE_USAGE_GAPS,
  snowflakeUsageEndDay,
  snowflakeUsageSql,
} from "./snowflake-usage-sync.ts";

const NOW = Date.UTC(2026, 10, 20, 9);
const DAY = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.snowflake_usage;
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const CFG: NimbusCostSnowflakeConfig = {
  warehouse: "COST_WH",
  role: "COST_READER",
  creditPriceUsd: 3,
};

let db: Database;
let vault: NimbusVault;
beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("snowflake.account", "xy12345.us-east-2.aws");
  await vault.set("snowflake.user", "cost_reader");
  await vault.set("snowflake.private_key", PEM);
});
afterEach(() => db.close());

function ctx(): SyncContext {
  upsertSchedulerRegistration(db, "snowflake_usage", DAY, Date.now(), false);
  return {
    ...buildSyncCapabilities({ vault, db, depth: "full" }, "snowflake_usage"),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter({
      snowflake_usage: { requestsPerMinute: 100000, burstSize: 1000 },
    }),
    depth: "full",
  } as SyncContext;
}

type Posted = { url: string; auth: string; body: Record<string, unknown> };

/** Snowflake answering every statement with `rows` (a cell "DAY" becomes the 3rd of the bound month), or `status`. */
function snowflake(answer: (p: Posted) => { status?: number; rows?: (string | null)[][] }) {
  const posted: Posted[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const p = { url, auth: new Headers(init?.headers).get("authorization") ?? "", body };
    posted.push(p);
    const a = answer(p);
    if (a.status !== undefined && a.status !== 200) return new Response("{}", { status: a.status });
    const from = String((body["bindings"] as Record<string, { value: string }>)["1"]?.value ?? "");
    const rows = (a.rows ?? []).map((r) =>
      r.map((v) => (v === "DAY" ? `${from.slice(0, 7)}-03` : v)),
    );
    return new Response(
      JSON.stringify({
        statementHandle: "h",
        resultSetMetaData: {
          numRows: rows.length,
          rowType: SF_USAGE_COLUMNS.map((c) => ({ name: c.toUpperCase() })),
          partitionInfo: [{}],
        },
        data: rows,
      }),
      { status: 200 },
    );
  };
  return { fetch, posted };
}

const sync = (
  f: ReturnType<typeof snowflake>["fetch"],
  cfg: NimbusCostSnowflakeConfig | null = CFG,
  now = NOW,
) =>
  createSnowflakeUsageSyncable({
    snowflake: () => cfg,
    now: () => now,
    fetch: f,
    sleep: async () => {},
    requestId: () => "r",
  });

describe("snowflakeUsageSql", () => {
  test("reads both views in the bound window, keys in order, idle never negative and cloud services excluded", () => {
    const sql = snowflakeUsageSql();
    expect(sql).toContain("SNOWFLAKE.ACCOUNT_USAGE.QUERY_ATTRIBUTION_HISTORY");
    expect(sql).toContain("SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY");
    expect(
      sql.match(/START_TIME >= TO_TIMESTAMP_LTZ\(\?\) AND START_TIME < TO_TIMESTAMP_LTZ\(\?\)/g),
    ).toHaveLength(2);
    expect(sql).toContain("WAREHOUSE_ID != 0");
    expect(sql).toContain("GREATEST(");
    expect(sql).toContain("NULLIF(TRIM(QUERY_TAG), '')");
    expect(sql).toContain("LEFT JOIN");
    const order = ["'dbt:'", "'airflow:'", "'tag:'", "'user:'"].map((k) => sql.indexOf(k));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(sql).toContain("TO_CHAR(CONVERT_TIMEZONE('UTC', START_TIME), 'YYYY-MM-DD')");
  });

  test("the current month ends at today's 00:00 UTC; a past month at the next month's first", () => {
    expect(snowflakeUsageEndDay("2026-11", NOW)).toBe("2026-11-20");
    expect(snowflakeUsageEndDay("2026-10", NOW)).toBe("2026-11-01");
  });
});

describe("the Snowflake usage sync", () => {
  test("nothing is read until a warehouse is set", async () => {
    const sf = snowflake(() => ({ rows: [] }));
    await sync(sf.fetch, { ...CFG, warehouse: null }).sync(ctx(), null);
    await sync(sf.fetch, null).sync(ctx(), null);
    expect(sf.posted).toEqual([]);
  });

  test("each month is written whole as credit lines under the account, run on the configured warehouse and role", async () => {
    const sf = snowflake(() => ({
      rows: [
        ["DAY", "ETL_WH", "dbt:model.shop.orders", "dbt", "1.5"],
        ["DAY", "ETL_WH", "warehouse-idle:ETL_WH", "idle", "0.5"],
      ],
    }));
    const r = await sync(sf.fetch).sync(ctx(), null);
    expect(sf.posted[0]?.url).toStartWith(
      "https://xy12345.us-east-2.aws.snowflakecomputing.com/api/v2/statements",
    );
    expect(sf.posted[0]?.body).toMatchObject({ warehouse: "COST_WH", role: "COST_READER" });
    const lines = readCostLines(db, {
      fromDay: "2000-01-01",
      toDay: "2100-01-01",
      sources: ["snowflake_usage"],
    });
    expect(lines).toHaveLength(2 * sf.posted.length);
    expect(lines.every((l) => l.billingAccountId === "xy12345.us-east-2.aws" && !l.priced)).toBe(
      true,
    );
    expect(r.itemsUpserted).toBe(lines.length);
    const nov = sf.posted.find(
      (p) =>
        (p.body["bindings"] as Record<string, { value: string }>)["1"]?.value ===
        "2026-11-01T00:00:00Z",
    );
    const novBindings = nov?.body["bindings"] as Record<string, { value: string }> | undefined;
    expect(novBindings?.["2"]?.value).toBe("2026-11-20T00:00:00Z");
  });

  test("an unquoted lowercase warehouse and role are sent as Snowflake stores them (uppercase)", async () => {
    const sf = snowflake(() => ({ rows: [] }));
    await sync(sf.fetch, { ...CFG, warehouse: "cost_wh", role: "cost_reader" }).sync(ctx(), null);
    expect(sf.posted[0]?.body).toMatchObject({ warehouse: "COST_WH", role: "COST_READER" });
    expect(sf.posted[0]?.body["parameters"]).toEqual({ TIMEZONE: "UTC" });
  });

  test("a JWT is minted per run", async () => {
    const sf = snowflake(() => ({ rows: [] }));
    await sync(sf.fetch, CFG, NOW).sync(ctx(), null);
    const first = sf.posted[0]?.auth;
    await sync(sf.fetch, CFG, NOW + 60_000).sync(ctx(), null);
    const later = sf.posted.at(-1)?.auth;
    expect(first).toMatch(/^Bearer /);
    expect(later).not.toBe(first);
  });

  test("a 403 is the account's access gap and writes nothing", async () => {
    const sf = snowflake(() => ({ status: 403 }));
    const r = await sync(sf.fetch).sync(ctx(), null);
    const cursor = decodeCostSyncCursor(PREFIX, r.cursor);
    expect(cursor.gaps["xy12345.us-east-2.aws"]).toBe(SNOWFLAKE_USAGE_GAPS.access);
    expect(
      readCostLines(db, {
        fromDay: "2000-01-01",
        toDay: "2100-01-01",
        sources: ["snowflake_usage"],
      }),
    ).toEqual([]);
  });

  test("an unreadable row leaves its month unwritten; the private key appears in no cursor", async () => {
    const sf = snowflake(() => ({ rows: [["DAY", "ETL_WH", "x", "bogus", "1"]] }));
    const r = await sync(sf.fetch).sync(ctx(), null);
    expect(
      readCostLines(db, {
        fromDay: "2000-01-01",
        toDay: "2100-01-01",
        sources: ["snowflake_usage"],
      }),
    ).toEqual([]);
    expect(String(r.cursor)).not.toContain("PRIVATE KEY");
    expect(JSON.stringify(decodeCostSyncCursor(PREFIX, r.cursor).gaps)).toContain(
      "could not be read",
    );
  });

  test("an account that is not a safe host name makes no request and says so", async () => {
    await vault.set("snowflake.account", "evil.example#");
    const sf = snowflake(() => ({ rows: [] }));
    const r = await sync(sf.fetch).sync(ctx(), null);
    expect(sf.posted).toEqual([]);
    expect(Object.values(decodeCostSyncCursor(PREFIX, r.cursor).gaps)).toContain(
      SNOWFLAKE_USAGE_GAPS.badAccount,
    );
  });
});
