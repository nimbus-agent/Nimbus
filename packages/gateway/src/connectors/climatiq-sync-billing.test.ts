// Final review on S5a-2: a billed Climatiq call is never repeated for a month whose input did not change.
// (1) a month waits out the restatement days before it is sent once; (2) batches already answered are kept and the
// next run resumes after them; a billed 200 that cannot be read is a recorded gap; a failed write re-writes with no
// call; (3) a pending month's record is never dropped by the 24-month cap.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";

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
import { createClimatiqSyncable } from "./climatiq-sync.ts";

const DAY2 = Date.UTC(2026, 11, 2, 9);
const DAY7 = Date.UTC(2026, 11, 7, 9);
const P = COST_SYNC_CURSOR_PREFIXES.climatiq;

let db: Database;
let vault: NimbusVault;
let dir: string;
beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("climatiq.api_key", "k");
  dir = mkdtempSync(join(tmpdir(), "nimbus-climatiq-bill-"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function ctx(over: Partial<SyncContext> = {}): SyncContext {
  upsertSchedulerRegistration(db, CLIMATIQ_SOURCE, 86_400_000, Date.now(), false);
  return {
    ...buildSyncCapabilities({ vault, db, depth: "full", configDir: dir }, CLIMATIQ_SOURCE),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter({
      climatiq: { requestsPerMinute: 100000, burstSize: 1000 },
    }),
    depth: "full",
    ...over,
  } as SyncContext;
}

function spendServices(n: number): void {
  const lines: CostLine[] = [];
  for (let i = 0; i < n; i += 1) {
    lines.push({
      source: "aws_billing",
      provider: "aws",
      billingAccountId: "a",
      billingPeriod: "2026-11",
      chargeDay: "2026-11-03",
      subAccountId: null,
      subAccountName: null,
      serviceName: `svc-${String(i).padStart(3, "0")}`,
      serviceCategory: null,
      regionId: null,
      resourceId: null,
      resourceName: null,
      skuId: null,
      chargeCategory: "usage",
      billedCost: 1,
      effectiveCost: 1,
      currency: "USD",
      tags: {},
      repo: null,
      workflow: null,
      model: null,
      importId: "x",
    });
  }
  replaceCostLines(
    db,
    { source: "aws_billing", provider: "aws", billingAccountId: "a", billingPeriod: "2026-11" },
    ["2026-11-03"],
    lines,
  );
}

const ok = {
  estimate: {
    co2e: 1,
    co2e_unit: "kg",
    co2e_calculation_method: "ar5",
    emission_factor: { id: "f" },
  },
};

function climatiq(answer: (items: unknown[], n: number) => Response) {
  const sizes: number[] = [];
  const fetch = async (_url: string, init?: RequestInit): Promise<Response> => {
    const items = JSON.parse(String(init?.body ?? "[]")) as unknown[];
    sizes.push(items.length);
    return answer(items, sizes.length);
  };
  return { sizes, fetch: fetch as unknown as typeof globalThis.fetch };
}
const allOk = (items: unknown[]) => new Response(JSON.stringify({ results: items.map(() => ok) }));

async function run(fetch: typeof globalThis.fetch, now: number, cursor: string | null, c = ctx()) {
  const r = await createClimatiqSyncable({ now: () => now, fetch }).sync(c, cursor);
  return r.cursor ?? null;
}

const carbon = () =>
  readCostLines(db, { fromDay: "2026-11-01", toDay: "2026-11-30" }).filter(
    (l) => l.source === CLIMATIQ_SOURCE,
  );

describe("Climatiq never re-bills an unchanged month (final review)", () => {
  test("a just-closed month waits out the restatement days, then is sent once", async () => {
    spendServices(2);
    const c = climatiq(allOk);
    const day2 = await run(c.fetch, DAY2, null);
    expect(c.sizes).toEqual([]);
    expect(decodeCostSyncCursor(P, day2).pending["climatiq"]).toContain("2026-11");
    const day7 = await run(c.fetch, DAY7, day2);
    await run(c.fetch, DAY7, day7);
    expect(c.sizes).toEqual([2]);
    expect(carbon()).toHaveLength(2);
  });

  test("a transient failure after a billed batch resumes after it, never re-sending it", async () => {
    spendServices(150);
    const first = climatiq((items, n) =>
      n === 1 ? allOk(items) : new Response("", { status: 503 }),
    );
    const c1 = await run(first.fetch, DAY7, null);
    expect(first.sizes).toEqual([100, 50]);
    expect(carbon()).toEqual([]);
    const second = climatiq(allOk);
    await run(second.fetch, DAY7, c1);
    expect(second.sizes).toEqual([50]);
    expect(carbon()).toHaveLength(150);
  });

  test("a billed 200 that cannot be read is a recorded gap, not re-sent", async () => {
    spendServices(2);
    const c = climatiq(() => new Response("{not json", { status: 200 }));
    const c1 = await run(c.fetch, DAY7, null);
    expect(Object.values(decodeCostSyncCursor(P, c1).gaps).join(" ")).toContain(
      "could not be read",
    );
    await run(c.fetch, DAY7, c1);
    expect(c.sizes).toEqual([2]);
  });

  test("a failed write keeps the answers: the next run writes with no call", async () => {
    spendServices(2);
    const c = climatiq(allOk);
    const failing = ctx();
    const c1 = await run(c.fetch, DAY7, null, {
      ...failing,
      replaceCostLinesForMonth: () => {
        throw new Error("disk full");
      },
    });
    expect(carbon()).toEqual([]);
    await run(c.fetch, DAY7, c1);
    expect(c.sizes).toEqual([2]);
    expect(carbon()).toHaveLength(2);
  });

  test("a pending month's record survives the 24-month cap", () => {
    const H = "b".repeat(64);
    const inputHash: Record<string, { hash: string; gap?: string }> = {
      "2024-01": { hash: H, gap: "no factor" },
    };
    for (let i = 0; i < 30; i += 1) {
      inputHash[new Date(Date.UTC(2024, 2 + i, 1)).toISOString().slice(0, 7)] = { hash: H };
    }
    const raw = encodeCostSyncCursor(P, {
      gaps: {},
      synced: {},
      pending: { climatiq: ["2024-01"] },
      inputHash,
    });
    expect(decodeCostSyncCursor(P, raw).inputHash?.["2024-01"]).toEqual({
      hash: H,
      gap: "no factor",
    });
  });
});
