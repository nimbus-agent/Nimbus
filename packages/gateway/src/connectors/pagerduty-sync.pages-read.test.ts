import { expect, test } from "bun:test";

import { pagesReadMs } from "../index/paging-read-store.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createPagerdutySyncable } from "./pagerduty-sync.ts";

/** Runs one sync over `answers`, a page each, and returns what it noted and when it began. */
async function run(
  answers: readonly (() => Response)[],
  token = "t",
): Promise<{ readMs: number | null; startedMs: number; endedMs: number }> {
  let page = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    if (!urlFromFetchInput(input).startsWith("https://api.pagerduty.com/incidents")) {
      return new Response("{}", { status: 500 });
    }
    const answer = answers[page];
    page += 1;
    if (answer === undefined) throw new Error(`no answer for page ${page}`);
    return answer();
  }) as typeof fetch;
  const db = createMemoryIndexDb();
  const ctx = {
    ...syncTestContext(db, createStubVault({ "pagerduty.api_token": token }), "pagerduty"),
    rateLimiter: new ProviderRateLimiter({
      pagerduty: { requestsPerMinute: 60_000, burstSize: 1000 },
    }),
  };
  const startedMs = Date.now();
  await createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} })
    .sync(ctx, null)
    .catch(() => undefined);
  const result = { readMs: pagesReadMs(db, "pagerduty"), startedMs, endedMs: Date.now() };
  db.close();
  return result;
}

const list = (more: boolean) => () => new Response(JSON.stringify({ incidents: [], more }));
const failed = () => new Response("{}", { status: 500 });

describeWithFetchRestore("pagerduty: when the pages were last read", () => {
  test("a complete run notes when it began", async () => {
    const r = await run([list(true), list(false)]);
    expect(r.readMs).toBeGreaterThanOrEqual(r.startedMs);
    expect(r.readMs).toBeLessThanOrEqual(r.endedMs);
  });

  test("a run that lost a page notes nothing, whichever page it was", async () => {
    expect((await run([failed])).readMs).toBeNull();
    expect((await run([list(true), failed])).readMs).toBeNull();
    expect((await run([list(true), () => new Response("<html>")])).readMs).toBeNull();
  });

  test("a run that stopped before the newest incidents notes nothing", async () => {
    expect((await run(Array.from({ length: 20 }, () => list(true)))).readMs).toBeNull();
  });

  test("a run without a token notes nothing", async () => {
    expect((await run([], "")).readMs).toBeNull();
  });
});
