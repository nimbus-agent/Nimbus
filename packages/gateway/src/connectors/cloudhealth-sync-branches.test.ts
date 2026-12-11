// The CloudHealth cost sync's edge branches over the REAL capabilities, store and index.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import pino from "pino";

import { COST_SYNC_CURSOR_PREFIXES, decodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import { LocalIndex } from "../index/local-index.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { buildSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { SyncContext } from "../sync/types.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { CLOUDHEALTH_GAPS, createCloudhealthSyncable } from "./cloudhealth-sync.ts";

const NOW = Date.UTC(2026, 10, 5, 9);
const DAY = 86_400_000;
const PREFIX = COST_SYNC_CURSOR_PREFIXES.cloudhealth;

let db: Database;
let vault: NimbusVault;
let penalties: number[];
beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("cloudhealth.api_key", "ch-secret");
  penalties = [];
});
afterEach(() => db.close());

function ctx(over: Partial<SyncContext> = {}): SyncContext {
  upsertSchedulerRegistration(db, "cloudhealth", DAY, Date.now(), false);
  const limiter = new ProviderRateLimiter({
    cloudhealth: { requestsPerMinute: 100000, burstSize: 1000 },
  });
  const rateLimiter = {
    acquire: (p: Parameters<typeof limiter.acquire>[0]) => limiter.acquire(p),
    penalise: (_p: unknown, ms: number) => {
      penalties.push(ms);
    },
  } as unknown as SyncContext["rateLimiter"];
  return {
    ...buildSyncCapabilities({ vault, db, depth: "full" }, "cloudhealth"),
    logger: pino({ level: "silent" }),
    rateLimiter,
    depth: "full",
    ...over,
  } as SyncContext;
}

const days = (from: number, to: number, month: string) =>
  Array.from({ length: to - from + 1 }, (_, i) => `${month}-${String(from + i).padStart(2, "0")}`);

function report(labels: readonly string[]): string {
  return JSON.stringify({
    dimensions: [
      { time: labels.map((label) => ({ name: label, label })) },
      { "AWS-Account": [{ name: "1", label: "111111111111" }] },
      { "AWS-Service-Category": [{ name: "ec2", label: "EC2" }] },
    ],
    data: labels.map(() => [[[2]]]),
  });
}

async function run(answer: () => Response, cursor: string | null = null, c = ctx()) {
  const r = await createCloudhealthSyncable({ now: () => NOW, fetch: async () => answer() }).sync(
    c,
    cursor,
  );
  return { cursor: r.cursor ?? null, decoded: decodeCostSyncCursor(PREFIX, r.cursor ?? null) };
}

describe("CloudHealth sync branches", () => {
  test("429 penalises the limiter by retry-after and retries", async () => {
    const { decoded } = await run(
      () => new Response("", { status: 429, headers: { "retry-after": "7" } }),
    );
    expect(penalties).toEqual([7000]);
    expect(decoded.gaps).toEqual({});
  });

  test("429 without retry-after penalises a minute", async () => {
    await run(() => new Response("", { status: 429 }));
    expect(penalties).toEqual([60_000]);
  });

  test("a redirect status retries; a 400 is a gap naming the status", async () => {
    expect((await run(() => new Response("", { status: 302 }))).decoded.gaps).toEqual({});
    expect((await run(() => new Response("", { status: 400 }))).decoded.gaps).toEqual({
      cloudhealth: CLOUDHEALTH_GAPS.refused(400),
    });
  });

  test("a body that is not JSON is a gap", async () => {
    const { decoded } = await run(() => new Response("<html>", { status: 200 }));
    expect(decoded.gaps).toEqual({ cloudhealth: "CloudHealth's report is not JSON" });
  });

  test("a failed write is shown first and the month is not recorded as full", async () => {
    const c = ctx({
      replaceCostLinesForMonth: () => {
        throw new Error("refused");
      },
    } as Partial<SyncContext>);
    const { decoded } = await run(
      () => new Response(report(days(1, 31, "2026-10")), { status: 200 }),
      null,
      c,
    );
    expect(decoded.gaps).toEqual({
      cloudhealth: "CloudHealth's 2026-10 lines could not be stored; that month was not updated",
    });
    expect(decoded.fullMonths).toBeUndefined();
  });

  test("no key keeps the earlier day, gap and full months", async () => {
    const first = await run(() => new Response(report(days(1, 31, "2026-10")), { status: 200 }));
    await vault.delete("cloudhealth.api_key");
    const second = await run(() => new Response("", { status: 500 }), first.cursor);
    expect(second.decoded.synced).toEqual(first.decoded.synced);
    expect(second.decoded.fullMonths).toEqual(["2026-10"]);
  });

  test("CodeRabbit: a stalled response is aborted by the deadline and retried", async () => {
    let signal: AbortSignal | undefined;
    // Bun's AbortSignal.timeout timer does not keep the loop alive on its own; the gateway always has other timers.
    const keepAlive = setInterval(() => undefined, 1000);
    const r = await createCloudhealthSyncable({
      now: () => NOW,
      timeoutMs: 20,
      // A server that never answers: only the request's own deadline ends the wait (a real fetch applies the
      // same signal to the body read).
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          signal = init?.signal ?? undefined;
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    })
      .sync(ctx(), null)
      .finally(() => clearInterval(keepAlive));
    expect(signal?.aborted).toBe(true);
    expect(decodeCostSyncCursor(PREFIX, r.cursor ?? null).gaps).toEqual({});
  });
});
