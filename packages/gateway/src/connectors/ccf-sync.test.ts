// The Cloud Carbon Footprint sync over the REAL capabilities, store and index; only CCF is scripted.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import pino from "pino";

import { CCF_SCOPE, CCF_SOURCE } from "../finops/carbon-lines.ts";
import { readCostLines } from "../finops/cost-line-store.ts";
import { COST_SYNC_CURSOR_PREFIXES, decodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import { LocalIndex } from "../index/local-index.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { buildSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { SyncContext } from "../sync/types.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { CCF_GAPS, createCcfSyncable } from "./ccf-sync.ts";

const NOW = Date.UTC(2026, 10, 3, 9); // 2026-11-03: November and October are read
const DAY = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.cloud_carbon_footprint;
const BASE = "https://ccf.example.test";

let db: Database;
let vault: NimbusVault;
beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("cloud_carbon_footprint.base_url", BASE);
});
afterEach(() => db.close());

function ctx(over: Partial<SyncContext> = {}): SyncContext {
  upsertSchedulerRegistration(db, CCF_SOURCE, DAY, Date.now(), false);
  return {
    ...buildSyncCapabilities({ vault, db, depth: "full" }, CCF_SOURCE),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter({
      cloud_carbon_footprint: { requestsPerMinute: 100000, burstSize: 1000 },
    }),
    depth: "full",
    ...over,
  } as SyncContext;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const est = (cloudProvider: string, co2e = 0.5) => ({
  cloudProvider,
  serviceName: "Compute",
  accountId: "a1",
  region: "r1",
  co2e,
  kilowattHours: 2,
});
const day = (d: string, estimates: unknown[]) => ({
  timestamp: `${d}T00:00:00.000Z`,
  serviceEstimates: estimates,
});

/** CCF: `answer(month)` per footprint request; every URL is recorded. */
function ccf(answer: (month: string) => Response) {
  const seen: string[] = [];
  const fetch = async (url: string): Promise<Response> => {
    seen.push(url);
    const start = new URL(url).searchParams.get("start") ?? "";
    return answer(start.slice(0, 7));
  };
  return { seen, fetch: fetch as unknown as typeof globalThis.fetch };
}

const both = (month: string) => json([day(`${month}-02`, [est("AWS"), est("GCP", 0.25)])]);

async function run(fetch: typeof globalThis.fetch, cursor: string | null = null, c = ctx()) {
  const s = createCcfSyncable({ now: () => NOW, fetch });
  const r = await s.sync(c, cursor);
  return { r, cursor: decodeCostSyncCursor(PREFIX, r.cursor) };
}

const stored = () =>
  readCostLines(db, { fromDay: "2026-10-01", toDay: "2026-11-30" }).filter(
    (l) => l.source === CCF_SOURCE,
  );

describe("CCF sync (Phase 8 S5a-1)", () => {
  test("a two-provider month is two provider writes, in kgCO2e under the fixed scope", async () => {
    const f = ccf(both);
    const { cursor } = await run(f.fetch);
    const lines = stored();
    expect(new Set(lines.map((l) => `${l.billingPeriod}/${l.provider}`))).toEqual(
      new Set(["2026-10/aws", "2026-10/gcp", "2026-11/aws", "2026-11/gcp"]),
    );
    expect(
      lines.every((l) => l.billingAccountId === CCF_SCOPE && l.consumedUnit === "kgCO2e"),
    ).toBe(true);
    expect(cursor.gaps).toEqual({});
  });

  test("a past month ends on its last day, the current month today; groupBy day, cache allowed", async () => {
    const f = ccf(both);
    await run(f.fetch);
    const q = f.seen.map((u) => new URL(u));
    expect(q.every((u) => u.origin === BASE && u.pathname === "/api/footprint")).toBe(true);
    expect(q.map((u) => [u.searchParams.get("start"), u.searchParams.get("end")]).sort()).toEqual([
      ["2026-10-01", "2026-10-31"],
      ["2026-11-01", "2026-11-03"],
    ]);
    expect(q.every((u) => u.searchParams.get("groupBy") === "day")).toBe(true);
    expect(q.every((u) => u.searchParams.get("ignoreCache") === "false")).toBe(true);
  });

  test("a provider absent on a later run is cleared, even after a full sync's cursor reset", async () => {
    await run(ccf(both).fetch);
    await run(ccf((m) => json([day(`${m}-02`, [est("AWS")])])).fetch, null);
    expect(new Set(stored().map((l) => l.provider))).toEqual(new Set(["aws"]));
  });

  test("a failed write keeps the provider's old lines and retries the month", async () => {
    await run(ccf(both).fetch);
    const c = ctx();
    const real = c.replaceCostLinesForMonth.bind(c);
    const failing: SyncContext = {
      ...c,
      replaceCostLinesForMonth: (t, l) => {
        if (t.provider === "gcp") throw new Error("disk full");
        return real(t, l);
      },
    };
    const { cursor } = await run(
      ccf((m) => json([day(`${m}-02`, [est("AWS")])])).fetch,
      null,
      failing,
    );
    expect(stored().some((l) => l.provider === "gcp")).toBe(true);
    expect(cursor.pending[CCF_SCOPE]?.length).toBeGreaterThan(0);
  });

  test("416 is a stated partial-data gap and writes nothing", async () => {
    const { cursor } = await run(ccf(() => new Response("", { status: 416 })).fetch);
    expect(stored()).toEqual([]);
    expect(Object.values(cursor.gaps).join(" ")).toContain("CCF reported partial data for");
  });

  test("a malformed estimate writes no provider for that month", async () => {
    const { cursor } = await run(
      ccf((m) => json([day(`${m}-02`, [est("AWS"), { cloudProvider: "GCP", co2e: 1 }])])).fetch,
    );
    expect(stored()).toEqual([]);
    expect(Object.values(cursor.gaps).length).toBeGreaterThan(0);
  });

  test("the {data} wrapper is read", async () => {
    await run(ccf((m) => json({ data: [day(`${m}-02`, [est("AWS")])] })).fetch);
    expect(stored()).toHaveLength(2);
  });

  test("a 5xx or a thrown fetch retries; another status is a gap naming it", async () => {
    const r1 = await run(ccf(() => new Response("", { status: 503 })).fetch);
    expect(r1.cursor.pending[CCF_SCOPE]?.length).toBeGreaterThan(0);
    const thrown = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof globalThis.fetch;
    const r2 = await run(thrown);
    expect(r2.cursor.pending[CCF_SCOPE]?.length).toBeGreaterThan(0);
    const r3 = await run(ccf(() => new Response("", { status: 404 })).fetch);
    expect(Object.values(r3.cursor.gaps).join(" ")).toContain("HTTP 404");
  });

  test("a body over the cap is a gap and writes nothing", async () => {
    const s = createCcfSyncable({ now: () => NOW, fetch: ccf(both).fetch, maxBodyBytes: 16 });
    const r = await s.sync(ctx(), null);
    expect(stored()).toEqual([]);
    expect(Object.values(decodeCostSyncCursor(PREFIX, r.cursor).gaps).join(" ")).toContain(
      "too large",
    );
  });

  test("a rejected base is the fixed gap, with no URL in it, and nothing is fetched", async () => {
    await vault.set("cloud_carbon_footprint.base_url", "http://remote.example.test/secret-path");
    const f = ccf(both);
    const { r, cursor } = await run(f.fetch);
    expect(f.seen).toEqual([]);
    expect(cursor.gaps).toEqual({ [CCF_SCOPE]: CCF_GAPS.base });
    expect(r.cursor ?? "").not.toContain("remote.example");
  });

  test("nothing is read without the key", async () => {
    await vault.delete("cloud_carbon_footprint.base_url");
    const f = ccf(both);
    const { cursor } = await run(f.fetch);
    expect(f.seen).toEqual([]);
    expect(cursor.gaps).toEqual({});
  });

  test("no gap or log text carries the base URL or the reply body", async () => {
    const { r } = await run(ccf(() => new Response("SECRET-BODY", { status: 400 })).fetch);
    expect(r.cursor ?? "").not.toContain("SECRET-BODY");
    expect(r.cursor ?? "").not.toContain("ccf.example.test");
  });

  test("final review: an unreachable CCF is a stated gap, and the months stay pending", async () => {
    const thrown = (async () => {
      throw new Error("self-signed certificate for https://ccf.example.test");
    }) as unknown as typeof globalThis.fetch;
    const { r, cursor } = await run(thrown);
    expect(cursor.gaps[CCF_SCOPE]).toBe(CCF_GAPS.unreachable);
    expect(cursor.pending[CCF_SCOPE]?.length).toBe(2);
    expect(r.cursor ?? "").not.toContain("ccf.example.test");
  });

  test("final review: an empty answer never erases a month the store holds", async () => {
    await run(ccf(both).fetch);
    const { cursor } = await run(ccf(() => json([])).fetch, null);
    expect(stored()).toHaveLength(4);
    expect(Object.values(cursor.gaps).join(" ")).toContain("no estimates");
  });

  test("final review: one refused month does not stop the other month", async () => {
    await run(ccf((m) => (m === "2026-11" ? new Response("", { status: 400 }) : both(m))).fetch);
    expect(new Set(stored().map((l) => l.billingPeriod))).toEqual(new Set(["2026-10"]));
  });
});

describe("CCF sync: an answer that cannot be finished", () => {
  test("a reply that breaks off mid-body retries the month, with no gap and no write", async () => {
    const broken = () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.error(new Error("connection reset"));
          },
        }),
      );
    const { cursor } = await run(ccf(broken).fetch);
    expect(cursor.gaps).toEqual({});
    expect(cursor.pending[CCF_SCOPE]).toContain("2026-11");
    expect(stored()).toEqual([]);
  });

  test("pages that never end stop at the page cap as a gap, and nothing is written", async () => {
    let n = 0;
    const fetch = (async () => {
      n += 1;
      // A full page every time, each different, so only the cap can stop it.
      return json([day("2026-11-02", [est("AWS", n)])]);
    }) as unknown as typeof globalThis.fetch;
    const r = await createCcfSyncable({ now: () => NOW, fetch, pageSize: 1 }).sync(ctx(), null);
    const cursor = decodeCostSyncCursor(PREFIX, r.cursor);
    expect(cursor.gaps[CCF_SCOPE]).toContain("could not be read in pages");
    expect(n).toBe(2 * 40); // 40 pages for each of the two months
    expect(stored()).toEqual([]);
  });
});
