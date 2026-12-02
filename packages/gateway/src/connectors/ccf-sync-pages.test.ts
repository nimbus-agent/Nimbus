// CodeRabbit on #2286: CCF's MongoDB cache answers at most `limit` (default 50,000) SERVICE estimates per request,
// applied before its group-by-day, so a month is read in `limit`/`skip` pages. Without MongoDB, CCF ignores both and
// answers the whole month at once. Also: every request takes a rate-limiter token, and a 429 penalises the provider.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import pino from "pino";

import { CCF_SOURCE } from "../finops/carbon-lines.ts";
import { readCostLines } from "../finops/cost-line-store.ts";
import { COST_SYNC_CURSOR_PREFIXES, decodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import { LocalIndex } from "../index/local-index.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { buildSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { SyncContext } from "../sync/types.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { createCcfSyncable } from "./ccf-sync.ts";

const NOW = Date.UTC(2026, 10, 3, 9);
const PREFIX = COST_SYNC_CURSOR_PREFIXES.cloud_carbon_footprint;

let db: Database;
let vault: NimbusVault;
beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("cloud_carbon_footprint.base_url", "https://ccf.example.test");
});
afterEach(() => db.close());

const limiterCalls: string[] = [];
function ctx(): SyncContext {
  upsertSchedulerRegistration(db, CCF_SOURCE, 86_400_000, Date.now(), false);
  const limiter = new ProviderRateLimiter({
    cloud_carbon_footprint: { requestsPerMinute: 100000, burstSize: 1000 },
  });
  return {
    ...buildSyncCapabilities({ vault, db, depth: "full" }, CCF_SOURCE),
    logger: pino({ level: "silent" }),
    rateLimiter: {
      acquire: async (p: string) => {
        limiterCalls.push(`acquire:${p}`);
        return limiter.acquire(p as "cloud_carbon_footprint");
      },
      penalise: (p: string, ms: number) => {
        limiterCalls.push(`penalise:${p}:${String(ms)}`);
      },
    },
    depth: "full",
  } as unknown as SyncContext;
}

const est = (cloudProvider: string) => ({
  cloudProvider,
  serviceName: "Compute",
  co2e: 0.5,
  kilowattHours: 2,
});
const page = (month: string, providers: string[]) =>
  new Response(
    JSON.stringify([
      { timestamp: `${month}-02T00:00:00.000Z`, serviceEstimates: providers.map(est) },
    ]),
    { status: 200 },
  );

function server(answer: (month: string, skip: number) => Response) {
  const seen: URL[] = [];
  const fetch = async (url: string): Promise<Response> => {
    const u = new URL(url);
    seen.push(u);
    return answer(
      (u.searchParams.get("start") ?? "").slice(0, 7),
      Number(u.searchParams.get("skip") ?? "0"),
    );
  };
  return { seen, fetch: fetch as unknown as typeof globalThis.fetch };
}

async function run(fetch: typeof globalThis.fetch) {
  const r = await createCcfSyncable({ now: () => NOW, fetch, pageSize: 2 }).sync(ctx(), null);
  return decodeCostSyncCursor(PREFIX, r.cursor);
}

const providersOf = (month: string) =>
  new Set(
    readCostLines(db, { fromDay: `${month}-01`, toDay: `${month}-31` })
      .filter((l) => l.source === CCF_SOURCE)
      .map((l) => l.provider),
  );

describe("CCF pages (Phase 8 S5a-1, CodeRabbit)", () => {
  test("a full page asks for the next one; a short page ends the month; every page is kept", async () => {
    const s = server((m, skip) => (skip === 0 ? page(m, ["AWS", "GCP"]) : page(m, ["AZURE"])));
    const cursor = await run(s.fetch);
    expect(providersOf("2026-11")).toEqual(new Set(["aws", "gcp", "azure"]));
    const nov = s.seen.filter((u) => u.searchParams.get("start") === "2026-11-01");
    expect(nov.map((u) => [u.searchParams.get("limit"), u.searchParams.get("skip")])).toEqual([
      ["2", "0"],
      ["2", "2"],
    ]);
    expect(cursor.gaps).toEqual({});
  });

  test("CCF without MongoDB ignores the limit: an answer past it is the whole month, read once", async () => {
    const s = server((m) => page(m, ["AWS", "GCP", "AZURE"]));
    await run(s.fetch);
    expect(s.seen.filter((u) => u.searchParams.get("start") === "2026-11-01")).toHaveLength(1);
    expect(providersOf("2026-11")).toEqual(new Set(["aws", "gcp", "azure"]));
  });

  test("a page repeated because skip was ignored is a gap, never counted twice", async () => {
    const s = server((m) => page(m, ["AWS", "GCP"]));
    const cursor = await run(s.fetch);
    expect(providersOf("2026-11")).toEqual(new Set());
    expect(Object.values(cursor.gaps).join(" ")).toContain("could not be read in pages");
  });

  test("every request takes a rate-limiter token; a 429 penalises the provider", async () => {
    limiterCalls.length = 0;
    await run(server((m) => page(m, ["AWS"])).fetch);
    expect(limiterCalls.filter((c) => c.startsWith("acquire:cloud_carbon_footprint"))).toHaveLength(
      2,
    );
    limiterCalls.length = 0;
    await run(
      server(() => new Response("", { status: 429, headers: { "retry-after": "7" } })).fetch,
    );
    expect(limiterCalls).toContain("penalise:cloud_carbon_footprint:7000");
  });
});
