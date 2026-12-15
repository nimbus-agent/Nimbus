import { expect, test } from "bun:test";

import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import type { SyncContext } from "../sync/types.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  type SyncTestFetchParams,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createSemgrepSyncable } from "./semgrep-sync.ts";

const PAGE_SIZE = 1000;
const VAULT = createStubVault({ "semgrep.token": "sgr", "semgrep.deployment_slug": "acme" });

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

/** One finding of the shared syntactic id `syn-twin` (the item key), on a given ref and status. */
function twin(id: number, status: string) {
  return { id, syntactic_id: "syn-twin", rule_name: "r", ref: `ref-${id}`, status };
}

/** Filler a full page needs; the mapper skips non-records, so it indexes nothing. */
function pad(findings: unknown[]): unknown[] {
  return [...findings, ...Array.from({ length: PAGE_SIZE - findings.length }, () => 0)];
}

/** Serves `pages[n]` for `page=n`. */
function serve(pages: readonly unknown[][]): void {
  globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
    const n = Number(new URL(urlFromFetchInput(input)).searchParams.get("page"));
    return Response.json({ findings: pages[n] ?? [] });
  }) as typeof fetch;
}

function stored(db: ReturnType<typeof createMemoryIndexDb>) {
  const rows = db
    .query("SELECT external_id, metadata FROM item WHERE service = 'semgrep'")
    .all() as { external_id: string; metadata: string }[];
  expect(rows).toHaveLength(1);
  return JSON.parse(rows[0]?.metadata ?? "{}") as Record<string, unknown>;
}

describeWithFetchRestore("semgrep sync: twins under one syntactic id keep the most open", () => {
  test("an open finding on page 0 is not overwritten by a fixed twin on page 1", async () => {
    const db = createMemoryIndexDb();
    serve([pad([twin(1, "open")]), [twin(2, "fixed")]]);
    await syncable().sync(ctxFor(db), null);
    const meta = stored(db);
    expect(meta["status"]).toBe("open");
    expect(meta["finding_id"]).toBe(1);
  });

  test("a fixed twin on page 0 is replaced by the open one on page 1", async () => {
    const db = createMemoryIndexDb();
    serve([pad([twin(2, "fixed")]), [twin(1, "open")]]);
    await syncable().sync(ctxFor(db), null);
    const meta = stored(db);
    expect(meta["status"]).toBe("open");
    expect(meta["finding_id"]).toBe(1);
  });

  test("itemsUpserted counts a twin once, in either page order", async () => {
    for (const pages of [
      [pad([twin(1, "open")]), [twin(2, "fixed")]],
      [pad([twin(2, "fixed")]), [twin(1, "open")]],
    ]) {
      serve(pages);
      const r = await syncable().sync(ctxFor(), null);
      expect(r.itemsUpserted).toBe(1);
    }
  });

  test("within one page, in either order", async () => {
    for (const order of [
      [twin(3, "ignored"), twin(4, "reviewing")],
      [twin(4, "reviewing"), twin(3, "ignored")],
    ]) {
      const db = createMemoryIndexDb();
      serve([order]);
      await syncable().sync(ctxFor(db), null);
      const meta = stored(db);
      expect(meta["status"]).toBe("reviewing");
      expect(meta["finding_id"]).toBe(4);
    }
  });

  test("the rank: open > reviewing/fixing/provisionally_ignored > ignored > fixed/removed", async () => {
    const cases: readonly [string, string, string][] = [
      ["fixing", "open", "open"],
      ["ignored", "provisionally_ignored", "provisionally_ignored"],
      ["removed", "ignored", "ignored"],
      ["fixed", "fixing", "fixing"],
    ];
    for (const [first, second, kept] of cases) {
      const db = createMemoryIndexDb();
      serve([[twin(1, first), twin(2, second)]]);
      await syncable().sync(ctxFor(db), null);
      expect(stored(db)["status"]).toBe(kept);
    }
  });
});

describeWithFetchRestore("semgrep sync: an HTTP error on the first findings page", () => {
  test("reports the failure: the incoming cursor is kept, nothing upserted", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (async (): Promise<Response> =>
      new Response("unauthorized", { status: 401 })) as unknown as typeof fetch;
    const incoming = "nimbus-semgrep1:earlier";
    const r = await syncable().sync(ctxFor(db), incoming);
    expect(r.cursor).toBe(incoming);
    expect(r.itemsUpserted).toBe(0);
  });

  test("an error after page 0 keeps the pages read and reports success", async () => {
    let calls = 0;
    globalThis.fetch = (async (): Promise<Response> => {
      calls += 1;
      return calls === 1
        ? Response.json({ findings: pad([twin(1, "open")]) })
        : new Response("down", { status: 503 });
    }) as unknown as typeof fetch;
    const r = await syncable().sync(ctxFor(), "nimbus-semgrep1:earlier");
    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).not.toBe("nimbus-semgrep1:earlier");
  });
});
