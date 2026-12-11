// The Snowflake usage sync's edge branches over the REAL capabilities, store and index; only Snowflake is scripted.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import pino from "pino";

import type { NimbusCostSnowflakeConfig } from "../config/cost-snowflake-toml.ts";
import { readCostLines } from "../finops/cost-line-store.ts";
import {
  COST_SYNC_CURSOR_PREFIXES,
  decodeCostSyncCursor,
  encodeCostSyncCursor,
} from "../finops/cost-source-gaps.ts";
import { SF_USAGE_COLUMNS } from "../finops/snowflake-usage-lines.ts";
import { LocalIndex } from "../index/local-index.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { buildSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { SyncContext } from "../sync/types.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { createSnowflakeUsageSyncable, SNOWFLAKE_USAGE_GAPS } from "./snowflake-usage-sync.ts";

const NOW = Date.UTC(2026, 10, 20, 9);
const DAY = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.snowflake_usage;
const ACCT = "xy12345.us-east-2.aws";
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const CFG: NimbusCostSnowflakeConfig = { warehouse: "COST_WH", role: null, creditPriceUsd: 3 };

let db: Database;
let vault: NimbusVault;
beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("snowflake.account", ACCT);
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

type Reply = { status: number; body?: unknown };
type Posted = { url: string; body: Record<string, unknown> };

const resultOf = (rows: (string | null)[][]) => ({
  statementHandle: "h",
  resultSetMetaData: {
    numRows: rows.length,
    rowType: SF_USAGE_COLUMNS.map((c) => ({ name: c.toUpperCase() })),
    partitionInfo: [{}],
  },
  data: rows,
});

/** Snowflake answering every request through `answer`. */
function snowflake(answer: (p: Posted) => Reply) {
  const posted: Posted[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const p = { url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> };
    posted.push(p);
    const a = answer(p);
    return new Response(JSON.stringify(a.body ?? {}), { status: a.status });
  };
  return { fetch, posted };
}

const ok = (rows: (string | null)[][] = []): Reply => ({ status: 200, body: resultOf(rows) });
const monthOf = (p: Posted): string =>
  String((p.body["bindings"] as Record<string, { value: string }> | undefined)?.["1"]?.value).slice(
    0,
    7,
  );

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

const lines = () =>
  readCostLines(db, { fromDay: "2000-01-01", toDay: "2100-01-01", sources: ["snowflake_usage"] });

describe("the Snowflake usage sync: before any request", () => {
  test("an unreadable config keeps the given cursor as it is", async () => {
    const sf = snowflake(() => ok());
    const cursor = encodeCostSyncCursor(PREFIX, { gaps: {}, synced: { [ACCT]: "x" }, pending: {} });
    const r = await sync(sf.fetch, null).sync(ctx(), cursor);
    expect(r.cursor).toBe(cursor);
    expect(sf.posted).toEqual([]);
  });

  test("a missing account, user or key reads nothing and keeps the cursor", async () => {
    for (const k of ["account", "user", "private_key"]) {
      await vault.delete(`snowflake.${k}`);
      const sf = snowflake(() => ok());
      const r = await sync(sf.fetch).sync(ctx(), null);
      expect(decodeCostSyncCursor(PREFIX, r.cursor)).toEqual({ gaps: {}, synced: {}, pending: {} });
      const cursor = encodeCostSyncCursor(PREFIX, { gaps: { a: "g" }, synced: {}, pending: {} });
      expect((await sync(sf.fetch).sync(ctx(), cursor)).cursor).toBe(cursor);
      expect(sf.posted).toEqual([]);
      await vault.set(`snowflake.${k}`, k === "private_key" ? PEM : k === "user" ? "u" : ACCT);
    }
    await vault.set("snowflake.user", "   ");
    const sf = snowflake(() => ok());
    await sync(sf.fetch).sync(ctx(), null);
    expect(sf.posted).toEqual([]);
  });

  test("an unusable key is the key gap, keeping this account's synced, pending and failed-scan state", async () => {
    await vault.set(
      "snowflake.private_key",
      "-----BEGIN PRIVATE KEY-----\nnope\n-----END PRIVATE KEY-----",
    );
    const prev = encodeCostSyncCursor(PREFIX, {
      gaps: {},
      synced: { [ACCT]: "2026-11-19", other: "2026-11-01" },
      pending: { [ACCT]: ["2026-10"] },
      failedScan: { [ACCT]: { "2026-10": "2026-11-19" } },
    });
    const sf = snowflake(() => ok());
    const r = await sync(sf.fetch).sync(ctx(), prev);
    expect(sf.posted).toEqual([]);
    expect(decodeCostSyncCursor(PREFIX, r.cursor)).toEqual({
      gaps: { [ACCT]: SNOWFLAKE_USAGE_GAPS.key },
      synced: { [ACCT]: "2026-11-19" },
      pending: { [ACCT]: ["2026-10"] },
      failedScan: { [ACCT]: { "2026-10": "2026-11-19" } },
    });
  });

  test("an unusable key with no earlier state is the key gap alone", async () => {
    await vault.set("snowflake.private_key", "nope");
    const r = await sync(snowflake(() => ok()).fetch).sync(ctx(), null);
    expect(decodeCostSyncCursor(PREFIX, r.cursor).gaps).toEqual({
      [ACCT]: SNOWFLAKE_USAGE_GAPS.key,
    });
  });
});

describe("the Snowflake usage sync: the months", () => {
  test("no role configured: none is sent", async () => {
    const sf = snowflake(() => ok());
    await sync(sf.fetch).sync(ctx(), null);
    expect(sf.posted.length).toBeGreaterThan(0);
    expect(sf.posted.every((p) => !("role" in p.body))).toBe(true);
  });

  test("on the first of the month the current month has an empty window and is not queried", async () => {
    const first = Date.UTC(2026, 10, 1, 9);
    const sf = snowflake(() => ok());
    await sync(sf.fetch, CFG, first).sync(ctx(), null);
    expect(sf.posted.length).toBeGreaterThan(0);
    expect(sf.posted.map(monthOf)).not.toContain("2026-11");
  });

  test("a statement that ran and failed is backed off: no second statement the same day", async () => {
    const failing = snowflake(() => ({ status: 422, body: { code: "002003" } }));
    const r1 = await sync(failing.fetch).sync(ctx(), null);
    const c1 = decodeCostSyncCursor(PREFIX, r1.cursor);
    expect(Object.keys(c1.failedScan?.[ACCT] ?? {}).length).toBeGreaterThan(0);
    expect(c1.gaps[ACCT] ?? JSON.stringify(c1)).toContain("002003");
    const again = snowflake(() => ok());
    const r2 = await sync(again.fetch).sync(ctx(), r1.cursor);
    const failedMonths = Object.keys(c1.failedScan?.[ACCT] ?? {});
    expect(again.posted.map(monthOf).filter((m) => failedMonths.includes(m))).toEqual([]);
    expect(r2.cursor).toContain(PREFIX);
    expect(JSON.stringify(decodeCostSyncCursor(PREFIX, r2.cursor))).toContain(
      "the next one runs on",
    );
  });

  test("a refusal with a code that is not a grant problem names the code without the setup hint", async () => {
    const sf = snowflake(() => ({ status: 422, body: { code: "100183" } }));
    const r = await sync(sf.fetch).sync(ctx(), null);
    const text = JSON.stringify(decodeCostSyncCursor(PREFIX, r.cursor));
    expect(text).toContain("Snowflake refused the usage statement (error 100183)");
    expect(text).not.toContain("USAGE_VIEWER");
  });

  test("a failure after the statement started is a gap naming the next credit-using run", async () => {
    const sf = snowflake(() => ({ status: 202, body: {} }));
    const r = await sync(sf.fetch).sync(ctx(), null);
    const c = decodeCostSyncCursor(PREFIX, r.cursor);
    expect(JSON.stringify(c)).toContain("a Snowflake request failed after the");
    expect(JSON.stringify(c)).toContain("uses warehouse credits");
    expect(Object.keys(c.failedScan?.[ACCT] ?? {}).length).toBeGreaterThan(0);
  });

  test("two unreadable rows are counted in the plural", async () => {
    const sf = snowflake(() =>
      ok([
        ["2026-11-03", "WH", "x", "bogus", "1"],
        ["2026-11-03", "WH", "y", "bogus", "1"],
      ]),
    );
    const r = await sync(sf.fetch).sync(ctx(), null);
    expect(JSON.stringify(decodeCostSyncCursor(PREFIX, r.cursor))).toContain("2 rows of the");
    expect(lines()).toEqual([]);
  });

  test("a store that refuses the lines is a retry, with an Error or any other thrown value", async () => {
    for (const thrown of [new Error("refused"), "refused"]) {
      const c = ctx();
      const refusing = {
        ...c,
        replaceCostLinesForMonth: () => {
          throw thrown;
        },
      } as SyncContext;
      const sf = snowflake(() => ok([["2026-11-03", "WH", "dbt:m", "dbt", "1"]]));
      const r = await sync(sf.fetch).sync(refusing, null);
      const cursor = decodeCostSyncCursor(PREFIX, r.cursor);
      expect(cursor.failedScan).toBeUndefined();
      expect(cursor.pending[ACCT]).toContain("2026-11");
      expect(lines()).toEqual([]);
    }
  });

  test("the default fetch, sleep and request id are used when none is injected", async () => {
    const original = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response("{}", { status: 403 });
    }) as typeof fetch;
    try {
      const r = await createSnowflakeUsageSyncable({ snowflake: () => CFG }).sync(ctx(), null);
      expect(decodeCostSyncCursor(PREFIX, r.cursor).gaps[ACCT]).toBe(SNOWFLAKE_USAGE_GAPS.access);
      expect(seen[0]).toMatch(
        /^https:\/\/xy12345\.us-east-2\.aws\.snowflakecomputing\.com\/api\/v2\/statements\?requestId=[0-9a-f-]{36}$/,
      );
    } finally {
      globalThis.fetch = original;
    }
  });
});
