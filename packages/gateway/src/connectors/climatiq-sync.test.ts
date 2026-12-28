// The Climatiq carbon sync over the REAL capabilities, store, index and [cost] config; only Climatiq is scripted.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";

import {
  DEFAULT_COST_CLIMATIQ_CONFIG,
  type NimbusCostClimatiqConfig,
} from "../config/cost-climatiq-toml.ts";
import { CLIMATIQ_SOURCE } from "../finops/climatiq-lines.ts";
import type { CostLine } from "../finops/cost-line.ts";
import { readCostLines, replaceCostLines } from "../finops/cost-line-store.ts";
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
import { CLIMATIQ_GAPS, createClimatiqSyncable } from "./climatiq-sync.ts";

// 2026-12-07: November is closed and past its restatement days; December is open.
const NOW = Date.UTC(2026, 11, 7, 9);
const P = COST_SYNC_CURSOR_PREFIXES.climatiq;
const KEY = "cq-secret-key";

let db: Database;
let vault: NimbusVault;
let dir: string;
beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("climatiq.api_key", KEY);
  dir = mkdtempSync(join(tmpdir(), "nimbus-climatiq-"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function ctx(): SyncContext {
  upsertSchedulerRegistration(db, CLIMATIQ_SOURCE, 86_400_000, Date.now(), false);
  return {
    ...buildSyncCapabilities({ vault, db, depth: "full", configDir: dir }, CLIMATIQ_SOURCE),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter({
      climatiq: { requestsPerMinute: 100000, burstSize: 1000 },
    }),
    depth: "full",
  } as SyncContext;
}

function spend(service: string, amount: number, day = "2026-11-03", provider = "aws"): void {
  const l: CostLine = {
    source: `${provider}_billing`,
    provider,
    billingAccountId: "acct-1234",
    billingPeriod: day.slice(0, 7),
    chargeDay: day,
    subAccountId: "sub-secret",
    subAccountName: "prod-secret",
    serviceName: service,
    serviceCategory: null,
    regionId: "us-east-1",
    resourceId: `res-${service}-${day}`,
    resourceName: null,
    skuId: null,
    chargeCategory: "usage",
    billedCost: amount,
    effectiveCost: amount,
    currency: "USD",
    tags: { team: "tag-secret" },
    repo: null,
    workflow: null,
    model: null,
    importId: "x",
  };
  replaceCostLines(
    db,
    {
      source: l.source,
      provider,
      billingAccountId: l.billingAccountId,
      billingPeriod: l.billingPeriod,
    },
    [day],
    [...readCostLines(db, { fromDay: day, toDay: day }).filter((x) => x.source === l.source), l],
  );
}

type Item = Record<string, unknown>;
const ok = (co2e: number, unit = "kg") => ({
  estimate: {
    co2e,
    co2e_unit: unit,
    co2e_calculation_method: "ar5",
    emission_factor: { id: "ef-1", activity_id: "x", source: "EXIOBASE" },
  },
  notices: [],
});

/** Climatiq: `answer(items, n)` per batch; every request is recorded. */
function climatiq(answer: (items: Item[], n: number) => Response) {
  const seen: { url: string; headers: Record<string, string>; items: Item[] }[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const items = JSON.parse(String(init?.body ?? "[]")) as Item[];
    seen.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, items });
    return answer(items, seen.length);
  };
  return { seen, fetch: fetch as unknown as typeof globalThis.fetch };
}
const allOk = (items: Item[]) =>
  new Response(JSON.stringify({ results: items.map(() => ok(1)) }), { status: 200 });

async function run(
  fetch: typeof globalThis.fetch,
  cursor: string | null = null,
  config: NimbusCostClimatiqConfig = DEFAULT_COST_CLIMATIQ_CONFIG,
) {
  const r = await createClimatiqSyncable({ now: () => NOW, fetch, config: () => config }).sync(
    ctx(),
    cursor,
  );
  return { raw: r.cursor ?? null, cursor: decodeCostSyncCursor(P, r.cursor ?? null) };
}

const carbon = () =>
  readCostLines(db, { fromDay: "2026-11-01", toDay: "2026-12-31" }).filter(
    (l) => l.source === CLIMATIQ_SOURCE,
  );

describe("Climatiq sync (Phase 8 S5a-2)", () => {
  test("a closed month: one batched POST, Bearer key, aggregated money only, carbon lines written", async () => {
    spend("EC2", 30);
    spend("EC2", 10, "2026-11-04");
    spend("S3", 5);
    spend("EC2", 7, "2026-12-01");
    const c = climatiq(allOk);
    await run(c.fetch);
    expect(c.seen).toHaveLength(1);
    expect(c.seen[0]?.url).toBe("https://api.climatiq.io/procurement/v1/spend/batch");
    expect(c.seen[0]?.headers["Authorization"]).toBe(`Bearer ${KEY}`);
    expect(c.seen[0]?.items).toEqual([
      {
        activity: { activity_id: DEFAULT_COST_CLIMATIQ_CONFIG.activityId },
        spend_year: 2026,
        spend_region: "US",
        money: 40,
        money_unit: "usd",
      },
      {
        activity: { activity_id: DEFAULT_COST_CLIMATIQ_CONFIG.activityId },
        spend_year: 2026,
        spend_region: "US",
        money: 5,
        money_unit: "usd",
      },
    ]);
    const body = JSON.stringify(c.seen[0]?.items);
    for (const secret of [
      "acct-1234",
      "sub-secret",
      "prod-secret",
      "res-",
      "tag-secret",
      "us-east-1",
    ]) {
      expect(body).not.toContain(secret);
    }
    expect(carbon().map((l) => [l.chargeDay, l.serviceName, l.consumedQuantity])).toEqual([
      ["2026-11-03", "EC2", 0.75],
      ["2026-11-03", "S3", 1],
      ["2026-11-04", "EC2", 0.25],
    ]);
  });

  test("the open month is never sent", async () => {
    spend("EC2", 7, "2026-12-01");
    const c = climatiq(allOk);
    const { cursor } = await run(c.fetch);
    expect(c.seen).toHaveLength(0);
    expect(cursor.pending["climatiq"]).toContain("2026-12");
  });

  test("an unchanged month is not sent again; a changed config re-sends it", async () => {
    spend("EC2", 30);
    const c = climatiq(allOk);
    const first = await run(c.fetch);
    await run(c.fetch, first.raw);
    expect(c.seen).toHaveLength(1);
    // A first sync again (no `synced`), so November is in the window; its record still holds the old input.
    const again = encodeCostSyncCursor(P, { ...decodeCostSyncCursor(P, first.raw), synced: {} });
    await run(c.fetch, again, { ...DEFAULT_COST_CLIMATIQ_CONFIG, region: "DE" });
    expect(c.seen).toHaveLength(2);
    expect(c.seen[1]?.items[0]?.["spend_region"]).toBe("DE");
  });

  test("batches of at most 100 items", async () => {
    for (let i = 0; i < 150; i += 1) spend(`svc-${String(i)}`, 1);
    const c = climatiq(allOk);
    await run(c.fetch);
    expect(c.seen.map((s) => s.items.length)).toEqual([100, 50]);
  });

  test("more groups than max_items is a stated gap, recorded so it is not sent again", async () => {
    for (let i = 0; i < 5; i += 1) spend(`svc-${String(i)}`, 1);
    const c = climatiq(allOk);
    const cfg = { ...DEFAULT_COST_CLIMATIQ_CONFIG, maxItems: 4 };
    const first = await run(c.fetch, null, cfg);
    expect(c.seen).toHaveLength(0);
    expect(Object.values(first.cursor.gaps).join(" ")).toContain("max_items");
    const again = await run(c.fetch, first.raw, cfg);
    expect(Object.values(again.cursor.gaps).join(" ")).toContain("max_items");
  });

  test("one failed item leaves the month unwritten, and the same input is not re-sent", async () => {
    spend("EC2", 30);
    spend("S3", 5);
    const c = climatiq(
      (items) =>
        new Response(
          JSON.stringify({
            results: items.map((_, i) =>
              i === 0
                ? ok(1)
                : { error: "bad", error_code: "no_emission_factors_found", message: "none" },
            ),
          }),
          { status: 200 },
        ),
    );
    const first = await run(c.fetch);
    expect(carbon()).toEqual([]);
    expect(Object.values(first.cursor.gaps).join(" ")).toContain("no emission factor");
    const again = await run(c.fetch, first.raw);
    expect(c.seen).toHaveLength(1);
    expect(Object.values(again.cursor.gaps).join(" ")).toContain("no emission factor");
  });

  test("an invalid item names its error code only", async () => {
    spend("EC2", 30);
    const c = climatiq(
      () =>
        new Response(
          JSON.stringify({ results: [{ error: "x", error_code: "invalid_input", message: KEY }] }),
          { status: 200 },
        ),
    );
    const { raw, cursor } = await run(c.fetch);
    expect(Object.values(cursor.gaps).join(" ")).toContain("invalid_input");
    expect(raw).not.toContain(KEY);
  });

  test("tonnes are converted; any other unit is refused", async () => {
    spend("EC2", 30);
    await run(
      climatiq((items) => new Response(JSON.stringify({ results: items.map(() => ok(2, "t")) })))
        .fetch,
    );
    expect(carbon()[0]?.consumedQuantity).toBe(2000);
    db.run("DELETE FROM cost_line WHERE source = 'climatiq'");
    const { cursor } = await run(
      climatiq((items) => new Response(JSON.stringify({ results: items.map(() => ok(2, "lb")) })))
        .fetch,
    );
    expect(carbon()).toEqual([]);
    expect(Object.values(cursor.gaps).join(" ")).toContain("unit");
  });

  test("401/403 is the access gap; a used-up quota stops the run; a throttle or 5xx retries", async () => {
    spend("EC2", 30);
    const status = (s: number, body: unknown = {}) =>
      climatiq(() => new Response(JSON.stringify(body), { status: s })).fetch;
    expect((await run(status(401))).cursor.gaps["climatiq"]).toBe(CLIMATIQ_GAPS.access);
    expect((await run(status(403))).cursor.gaps["climatiq"]).toBe(CLIMATIQ_GAPS.access);
    const quota = await run(status(429, { error_code: "quota_exceeded" }));
    expect(quota.cursor.gaps["climatiq"]).toBe(CLIMATIQ_GAPS.quota);
    expect(quota.cursor.inputHash).toBeUndefined();
    for (const f of [
      status(429, { error_code: "temporarily_rate_limited" }),
      status(503),
      status(500),
    ]) {
      const r = await run(f);
      expect(r.cursor.pending["climatiq"]).toContain("2026-11");
      expect(r.cursor.inputHash).toBeUndefined();
    }
  });

  test("a malformed [cost] makes no request and records no hash", async () => {
    spend("EC2", 30);
    writeFileSync(join(dir, "nimbus.toml"), '[cost.climatiq]\nregion = "nowhere"\n');
    const c = climatiq(allOk);
    const { cursor } = await run(c.fetch);
    expect(c.seen).toHaveLength(0);
    expect(cursor.gaps["climatiq"]).toContain("nimbus.toml [cost] has an error");
    expect(cursor.inputHash).toBeUndefined();
  });

  test("a previously estimated month whose positive spend is now gone is cleared", async () => {
    spend("EC2", 30);
    const first = await run(climatiq(allOk).fetch);
    expect(carbon()).toHaveLength(1);
    db.run("DELETE FROM cost_line WHERE source = 'aws_billing'");
    await run(
      climatiq(allOk).fetch,
      encodeCostSyncCursor(P, { ...decodeCostSyncCursor(P, first.raw), synced: {} }),
    );
    expect(carbon()).toEqual([]);
  });

  test("nothing is read or sent without the key, and the key is never in the cursor", async () => {
    spend("EC2", 30);
    const c = climatiq(allOk);
    const { raw } = await run(c.fetch);
    expect(raw).not.toContain(KEY);
    await vault.delete("climatiq.api_key");
    const none = climatiq(allOk);
    await run(none.fetch);
    expect(none.seen).toHaveLength(0);
  });

  test("CodeRabbit: only a 400 or 422 is a recorded gap; any other non-2xx retries with nothing recorded", async () => {
    spend("EC2", 30);
    const status = (s: number) =>
      climatiq(() => new Response(JSON.stringify({ error_code: "invalid_input" }), { status: s }))
        .fetch;
    for (const s of [404, 408, 409, 413]) {
      const r = await run(status(s));
      expect(r.cursor.pending["climatiq"]).toContain("2026-11");
      expect(r.cursor.inputHash).toBeUndefined();
    }
    for (const s of [400, 422]) {
      const r = await run(status(s));
      expect(r.cursor.inputHash?.["2026-11"]?.gap).toContain("invalid_input");
    }
  });

  test("a thrown request retries the month and records nothing", async () => {
    spend("EC2", 30);
    const boom = (async () => {
      throw new Error("socket hang up");
    }) as unknown as typeof globalThis.fetch;
    const r = await run(boom);
    expect(r.cursor.pending["climatiq"]).toContain("2026-11");
    expect(r.cursor.inputHash).toBeUndefined();
    expect(carbon()).toEqual([]);
  });

  test("a 200 whose body is not JSON is a recorded unreadable-answer gap, never re-sent", async () => {
    spend("EC2", 30);
    const c = climatiq(() => new Response("<html>oops</html>", { status: 200 }));
    const first = await run(c.fetch);
    expect(first.cursor.inputHash?.["2026-11"]?.gap).toBe(CLIMATIQ_GAPS.unreadable("2026-11"));
    await run(c.fetch, first.raw);
    expect(c.seen).toHaveLength(1);
  });

  test("a 429 whose body is not JSON still backs off and retries", async () => {
    spend("EC2", 30);
    const c = climatiq(
      () => new Response("slow down", { status: 429, headers: { "retry-after": "soon" } }),
    );
    const r = await run(c.fetch);
    expect(r.cursor.pending["climatiq"]).toContain("2026-11");
    expect(r.cursor.inputHash).toBeUndefined();
  });

  test("a results array of the wrong length, or an estimate without a usable co2e, is unreadable", async () => {
    spend("EC2", 30);
    spend("S3", 5);
    const short = climatiq(
      () => new Response(JSON.stringify({ results: [ok(1)] }), { status: 200 }),
    );
    expect((await run(short.fetch)).cursor.inputHash?.["2026-11"]?.gap).toBe(
      CLIMATIQ_GAPS.unreadable("2026-11"),
    );
    for (const bad of [
      {},
      { estimate: { co2e: -1, co2e_unit: "kg" } },
      { estimate: { co2e: "x" } },
    ]) {
      const c = climatiq(
        (items) => new Response(JSON.stringify({ results: items.map(() => bad) }), { status: 200 }),
      );
      expect((await run(c.fetch)).cursor.inputHash?.["2026-11"]?.gap).toBe(
        CLIMATIQ_GAPS.unreadable("2026-11"),
      );
    }
    const noList = climatiq(
      () => new Response(JSON.stringify({ results: "nope" }), { status: 200 }),
    );
    expect((await run(noList.fetch)).cursor.inputHash?.["2026-11"]?.gap).toBe(
      CLIMATIQ_GAPS.unreadable("2026-11"),
    );
  });

  test("an estimate without a method or factor is still written, labelled unknown", async () => {
    spend("EC2", 30);
    const c = climatiq(
      () =>
        new Response(JSON.stringify({ results: [{ estimate: { co2e: 2, co2e_unit: "kg" } }] }), {
          status: 200,
        }),
    );
    await run(c.fetch);
    expect(carbon()).not.toEqual([]);
    expect(JSON.stringify(carbon())).toContain("unknown");
  });

  test("an item error with a hostile error code is reported as unknown, not echoed", async () => {
    spend("EC2", 30);
    const c = climatiq(
      () =>
        new Response(
          JSON.stringify({ results: [{ error: "x", error_code: "Bad Code!<script>" }] }),
          {
            status: 200,
          },
        ),
    );
    const gap = (await run(c.fetch)).cursor.inputHash?.["2026-11"]?.gap ?? "";
    expect(gap).toBe(CLIMATIQ_GAPS.refused("unknown"));
    expect(gap).not.toContain("script");
  });
});

describe("Climatiq sync: spend that cannot be estimated", () => {
  test("a service whose month nets to a credit is not sent, and the month says so", async () => {
    spend("EC2", 30);
    spend("Refunds", 10, "2026-11-04");
    spend("Refunds", -15, "2026-11-05");
    const c = climatiq(allOk);
    const { cursor } = await run(c.fetch);
    expect(c.seen.flatMap((s) => s.items)).toHaveLength(1);
    expect(carbon()).toHaveLength(1);
    expect(cursor.gaps["climatiq"]).toContain(
      "1 service groups had no positive spend in 2026-11 and were not estimated",
    );
  });
});
