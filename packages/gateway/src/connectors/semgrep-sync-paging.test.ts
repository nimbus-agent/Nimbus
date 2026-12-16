import { expect, test } from "bun:test";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import type { SyncContext } from "../sync/types.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  expectServiceItemCount,
  type SyncTestFetchParams,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createSemgrepSyncable } from "./semgrep-sync.ts";

/** Semgrep's documented page size bound is 100..3000; the sync asks for 1000. */
const PAGE_SIZE = 1000;
const MAX_PAGES = 20;

function apiFinding(n: number) {
  return { id: n, syntactic_id: `syn-${n}`, rule_name: "r", rule_message: "m", status: "open" };
}

function page(start: number, count: number): string {
  // The API's reply: `{ findings: [...] }`, no cursor.
  return JSON.stringify({
    findings: Array.from({ length: count }, (_, i) => apiFinding(start + i)),
  });
}

const VAULT = createStubVault({ "semgrep.token": "sgr", "semgrep.deployment_slug": "acme" });

/** A context whose rate limiter never waits: the walk under test makes up to 20 requests. */
function ctxFor(db = createMemoryIndexDb()): SyncContext {
  return {
    ...syncTestContext(db, VAULT, "semgrep"),
    rateLimiter: new ProviderRateLimiter({
      semgrep: { requestsPerMinute: 1_000_000, burstSize: 100_000 },
    }),
  };
}

function syncable() {
  return createSemgrepSyncable({ ensureSemgrepMcpRunning: async () => {} });
}

/** Records every requested URL and answers page n with `sizes[n]` findings. */
function servePages(sizes: readonly number[]): URL[] {
  const urls: URL[] = [];
  globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
    const u = new URL(urlFromFetchInput(input));
    urls.push(u);
    const n = Number(u.searchParams.get("page"));
    const size = sizes[n] ?? 0;
    return new Response(page(n * PAGE_SIZE, size), { status: 200 });
  }) as typeof fetch;
  return urls;
}

describeWithFetchRestore("semgrep sync: pages the findings API as documented", () => {
  test("pages page=0,1,… until a short page", async () => {
    const db = createMemoryIndexDb();
    const urls = servePages([PAGE_SIZE, PAGE_SIZE, 3]);
    const r = await syncable().sync(ctxFor(db), null);
    expect(urls.map((u) => u.searchParams.get("page"))).toEqual(["0", "1", "2"]);
    expect(r.itemsUpserted).toBe(2 * PAGE_SIZE + 3);
    expectServiceItemCount(db, "semgrep", 2 * PAGE_SIZE + 3);
  });

  test("sends page_size=1000 and issue_type=sast, and no status, statuses or cursor", async () => {
    const urls = servePages([1]);
    await syncable().sync(ctxFor(), null);
    const [u] = urls;
    expect(u?.pathname).toBe("/api/v1/deployments/acme/findings");
    expect(u?.searchParams.get("page_size")).toBe(String(PAGE_SIZE));
    expect(u?.searchParams.get("issue_type")).toBe("sast");
    for (const absent of ["status", "statuses", "cursor"]) {
      expect(u?.searchParams.has(absent)).toBe(false);
    }
  });

  test("an empty first page ends the walk", async () => {
    const urls = servePages([0]);
    const r = await syncable().sync(ctxFor(), null);
    expect(urls).toHaveLength(1);
    expect(r.itemsUpserted).toBe(0);
  });

  test("stops at MAX_PAGES_PER_CYCLE (20) full pages: 20 000 findings per cycle", async () => {
    // Full pages of entries the mapper skips: the page count is what is under test, and 20 000 real
    // upserts would only slow the run.
    const urls: URL[] = [];
    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      urls.push(new URL(urlFromFetchInput(input)));
      return Response.json({ findings: Array.from({ length: PAGE_SIZE }, () => 0) });
    }) as typeof fetch;
    const r = await syncable().sync(ctxFor(), null);
    expect(urls).toHaveLength(MAX_PAGES);
    expect(urls.at(-1)?.searchParams.get("page")).toBe(String(MAX_PAGES - 1));
    expect(r.itemsUpserted).toBe(0);
  });

  test("a failed page ends the walk and keeps what was indexed", async () => {
    const db = createMemoryIndexDb();
    let calls = 0;
    globalThis.fetch = (async (): Promise<Response> => {
      calls += 1;
      return calls === 1
        ? new Response(page(0, PAGE_SIZE), { status: 200 })
        : new Response("down", { status: 503 });
    }) as unknown as typeof fetch;
    const r = await syncable().sync(ctxFor(db), null);
    expect(calls).toBe(2);
    expect(r.itemsUpserted).toBe(PAGE_SIZE);
  });

  test("a finding with a numeric id and no syntactic_id is indexed under its id", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (async (): Promise<Response> =>
      new Response(JSON.stringify({ findings: [{ id: 777, rule_name: "r" }] }), {
        status: 200,
      })) as unknown as typeof fetch;
    const r = await syncable().sync(ctxFor(db), null);
    expect(r.itemsUpserted).toBe(1);
    const row = db
      .query("SELECT external_id, metadata FROM item WHERE service = 'semgrep'")
      .get() as { external_id: string; metadata: string };
    expect(row.external_id).toBe("777");
    const meta = JSON.parse(row.metadata) as Record<string, unknown>;
    expect(meta["finding_id"]).toBe(777);
    expect(meta["issue_type"]).toBe("sast");
  });
});
