import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import os from "node:os";
import pino from "pino";
import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import { unboundSyncCapabilities } from "../../sync/sync-capabilities.ts";
import type { SyncContext } from "../../sync/types.ts";
import { RateLimitError, UnauthenticatedError } from "../../sync/types.ts";
import {
  createExtensionSyncable,
  EXTENSION_SYNC_BUDGET,
  ExtensionSyncCancelledError,
} from "./extension-syncable.ts";
import type { ExtensionSyncRequest } from "./sync-response.ts";
import { deps, wire } from "./testing/extension-syncable.test-helpers.ts";

/** A context whose writes are recorded; `writeBatch` records batch boundaries. */
function recordingCtx(): { ctx: SyncContext; upserts: string[]; batches: string[][] } {
  const upserts: string[] = [];
  const batches: string[][] = [];
  let current: string[] | null = null;
  const ctx = {
    ...unboundSyncCapabilities(),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter(),
    sandboxCwd: os.tmpdir(),
    credentialFor: () => ({ credential: "personal" as const }),
    runTeamList: async () => [],
    depth: "full" as const,
    upsertItem: (row: { externalId: string }) => {
      upserts.push(row.externalId);
      current?.push(row.externalId);
    },
    writeBatch: <T>(fn: () => T): T => {
      const batch: string[] = [];
      current = batch;
      try {
        return fn();
      } finally {
        batches.push(batch);
        current = null;
      }
    },
  } as unknown as SyncContext;
  return { ctx, upserts, batches };
}

const openDbs: Database[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

describe("createExtensionSyncable", () => {
  test("loops pages within one run and returns hasMore false", async () => {
    const reqs: ExtensionSyncRequest[] = [];
    const pages = [wire(["1", "2"], "c1", true), wire(["3"], "c2", true), wire(["4"], "c3", false)];
    const s = createExtensionSyncable(
      deps({
        callSync: async (req) => {
          reqs.push(req);
          return pages[reqs.length - 1];
        },
      }),
    );
    const { ctx, upserts, batches } = recordingCtx();
    const r = await s.sync(ctx, "c0");
    expect(r).toMatchObject({ cursor: "c3", itemsUpserted: 4, hasMore: false });
    expect(upserts).toEqual(["1", "2", "3", "4"]);
    expect(batches).toEqual([["1", "2"], ["3"], ["4"]]);
    expect(reqs.map((q) => q.cursor)).toEqual(["c0", "c1", "c2"]);
    expect(reqs[0]?.depth).toBe("full");
    expect(Number.isFinite(reqs[0]?.historyFloorMs)).toBe(true);
    expect(s.serviceId).toBe("ext_x");
    expect(s.initialSyncDepthDays).toBe(30);
  });

  test("not configured -> no-op, never calls the extension", async () => {
    let calls = 0;
    const s = createExtensionSyncable(
      deps({
        isConfigured: async () => false,
        callSync: async () => {
          calls += 1;
          return wire([], null, false);
        },
      }),
    );
    const r = await s.sync(recordingCtx().ctx, "cur");
    expect(calls).toBe(0);
    expect(r).toMatchObject({ cursor: "cur", itemsUpserted: 0, hasMore: false });
  });

  test("timeout on page 3 fails the run and keeps pages 1-2", async () => {
    let n = 0;
    const s = createExtensionSyncable(
      deps({
        callSync: async () => {
          n += 1;
          if (n === 3) throw new Error("sync call exceeded 60000ms");
          return wire([`p${n}`], `c${n}`, true);
        },
      }),
    );
    const { ctx, upserts } = recordingCtx();
    await expect(s.sync(ctx, null)).rejects.toThrow(/exceeded/);
    expect(upserts).toEqual(["p1", "p2"]);
  });

  test("stops at maxPages and still reports hasMore false with the last cursor", async () => {
    let n = 0;
    const s = createExtensionSyncable(
      deps({
        budget: { ...EXTENSION_SYNC_BUDGET, maxPages: 2 },
        callSync: async () => {
          n += 1;
          return wire([`p${n}`], `c${n}`, true);
        },
      }),
    );
    const r = await s.sync(recordingCtx().ctx, null);
    expect(n).toBe(2);
    expect(r).toMatchObject({ cursor: "c2", hasMore: false, itemsUpserted: 2 });
  });

  test("stops once maxMs has elapsed", async () => {
    let n = 0;
    const s = createExtensionSyncable(
      deps({
        budget: { ...EXTENSION_SYNC_BUDGET, maxMs: 1 },
        callSync: async () => {
          n += 1;
          await new Promise((r) => setTimeout(r, 15));
          return wire([`p${n}`], `c${n}`, true);
        },
      }),
    );
    const r = await s.sync(recordingCtx().ctx, null);
    expect(n).toBe(1);
    expect(r.cursor).toBe("c1");
  });

  test("dropped counts are summed across pages and returned", async () => {
    const bad = { type: "tweet", externalId: "z", title: "t", modifiedAt: 1, metadata: {} };
    const pages = [
      { ...wire(["1"], "c1", true), items: [...wire(["1"], null, false).items, bad] },
      { ...wire(["2"], "c2", false), items: [...wire(["2"], null, false).items, bad, bad] },
    ];
    let n = 0;
    const s = createExtensionSyncable(deps({ callSync: async () => pages[n++] }));
    const r = await s.sync(recordingCtx().ctx, null);
    expect(r.dropped).toEqual({ undeclaredType: 3, malformed: 0, oversized: 0 });
    expect(r.itemsUpserted).toBe(2);
  });

  test("rate_limited -> RateLimitError carrying retryAfterMs", async () => {
    const s = createExtensionSyncable(
      deps({ callSync: async () => ({ status: "rate_limited", retryAfterMs: 5_000 }) }),
    );
    const before = Date.now();
    const err = await s.sync(recordingCtx().ctx, null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfter.getTime()).toBeGreaterThanOrEqual(before + 5_000);
  });

  test("unauthenticated -> UnauthenticatedError", async () => {
    const s = createExtensionSyncable(
      deps({ callSync: async () => ({ status: "unauthenticated" }) }),
    );
    await expect(s.sync(recordingCtx().ctx, null)).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  /** Pages 1..n-1 answer ok with cursors c1..c(n-1); page n answers `stop`. */
  function stopsOnPage(n: number, stop: unknown): { callSync: () => Promise<unknown> } {
    let k = 0;
    return {
      callSync: async () => {
        k += 1;
        return k === n ? stop : wire([`p${k}`], `c${k}`, true);
      },
    };
  }

  test("rate_limited on page 3 carries page 2's cursor and keeps pages 1-2", async () => {
    const s = createExtensionSyncable(
      deps(stopsOnPage(3, { status: "rate_limited", retryAfterMs: 5_000 })),
    );
    const { ctx, upserts } = recordingCtx();
    const err = await s.sync(ctx, "c0").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).resumeCursor).toBe("c2");
    expect(upserts).toEqual(["p1", "p2"]);
  });

  test("unauthenticated on page 3 carries page 2's cursor and keeps pages 1-2", async () => {
    const s = createExtensionSyncable(deps(stopsOnPage(3, { status: "unauthenticated" })));
    const { ctx, upserts } = recordingCtx();
    const err = await s.sync(ctx, "c0").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthenticatedError);
    expect((err as UnauthenticatedError).resumeCursor).toBe("c2");
    expect(upserts).toEqual(["p1", "p2"]);
  });

  test("rate_limited or unauthenticated on the FIRST page carries no cursor", async () => {
    const rl = await createExtensionSyncable(
      deps(stopsOnPage(1, { status: "rate_limited", retryAfterMs: 5_000 })),
    )
      .sync(recordingCtx().ctx, "c0")
      .catch((e: unknown) => e);
    expect(rl).toBeInstanceOf(RateLimitError);
    expect((rl as RateLimitError).resumeCursor).toBeUndefined();
    const ua = await createExtensionSyncable(deps(stopsOnPage(1, { status: "unauthenticated" })))
      .sync(recordingCtx().ctx, "c0")
      .catch((e: unknown) => e);
    expect(ua).toBeInstanceOf(UnauthenticatedError);
    expect((ua as UnauthenticatedError).resumeCursor).toBeUndefined();
  });

  test("preflight wraps the confinement reason; null when it can confine", () => {
    expect(createExtensionSyncable(deps()).preflight?.()).toBeNull();
    const msg = createExtensionSyncable(deps({ canConfine: () => "no bwrap" })).preflight?.();
    expect(msg).toBe(
      "sandbox cannot confine this extension: no bwrap — fix it (see `nimbus doctor`), then run `nimbus connector resume ext_x`",
    );
  });
});

describe("liveness token", () => {
  test("withdrawn between pages: page 1 is kept, page 2 is never called", async () => {
    let checks = 0;
    let calls = 0;
    const s = createExtensionSyncable(
      deps({
        // Live for page 1's pre-call and post-call checks, withdrawn from then on.
        isLive: () => {
          checks += 1;
          return checks <= 2;
        },
        callSync: async () => {
          calls += 1;
          return wire([`i${calls}`], `c${calls}`, true);
        },
      }),
    );
    const { ctx, upserts } = recordingCtx();
    const err = await s.sync(ctx, null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtensionSyncCancelledError);
    expect(calls).toBe(1);
    expect(upserts).toEqual(["i1"]);
  });

  test("withdrawn while a call is pending: its page is not written", async () => {
    let live = true;
    const s = createExtensionSyncable(
      deps({
        isLive: () => live,
        callSync: async () => {
          live = false;
          return wire(["late"], "c", true);
        },
      }),
    );
    const { ctx, upserts } = recordingCtx();
    const err = await s.sync(ctx, null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtensionSyncCancelledError);
    expect(upserts).toEqual([]);
  });
});
