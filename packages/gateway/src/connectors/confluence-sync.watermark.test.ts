import { expect, test } from "bun:test";
import { createConfluenceSyncable } from "./confluence-sync.ts";
import {
  describeWithFetchRestore,
  expectServiceItemCount,
  type SyncTestFetchParams,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import {
  makeCtx,
  makeFetch,
  makePageResult,
  makeWatermarkCursor,
} from "./testing/confluence-sync.test-helpers.ts";

describeWithFetchRestore("confluence-sync", () => {
  // -------------------------------------------------------------------------
  // confluenceWatermarkStopOrBumpMax: watermark stop branch
  // An item whose `when` is ≤ existing watermark causes shouldStop = true (lines 97-98)
  // -------------------------------------------------------------------------
  test("stops pagination when item is at or before the watermark", async () => {
    // watermark = 2026-04-01T12:00:00Z; item when = 2026-04-01T10:00:00Z (older → stop)
    const watermarkCursor = makeWatermarkCursor("2026-04-01T12:00:00.000+0000");
    const ctx = makeCtx();

    let callCount = 0;
    globalThis.fetch = ((_input: SyncTestFetchParams[0]) => {
      callCount += 1;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            results: [
              makePageResult({
                history: {
                  lastUpdated: {
                    when: "2026-04-01T10:00:00.000+0000", // older than watermark → stop
                    by: { accountId: "acc-1", displayName: "A", email: "a@b.com" },
                  },
                },
              }),
            ],
          }),
          { status: 200 },
        ),
      );
    }) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, watermarkCursor);
    // The item was at/before watermark so upserted = 0 and shouldStop caused early exit
    expect(r.itemsUpserted).toBe(0);
    // Only one fetch call (stopped immediately)
    expect(callCount).toBe(1);
  });

  // -------------------------------------------------------------------------
  // confluenceWatermarkStopOrBumpMax: when empty string → returns false (line 94)
  // -------------------------------------------------------------------------
  test("treats page with empty when string as no-watermark (upserts without stopping)", async () => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({
        results: [
          {
            type: "page",
            id: "444",
            title: "Empty When",
            history: { lastUpdated: { when: "" } },
          },
        ],
      }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Pagination: two pages of results (lines 225-234)
  // First batch full (25 items — the page-fetch limit), second batch shorter → stops
  // -------------------------------------------------------------------------
  test("fetches multiple pages when first batch is full (limit=25)", async () => {
    const ctx = makeCtx();
    let callCount = 0;

    globalThis.fetch = ((_input: SyncTestFetchParams[0]) => {
      callCount += 1;
      let results: unknown[];
      if (callCount === 1) {
        // Full batch of 25 pages — the server can never return more than the
        // requested `limit`, so this pins the `results.length === limit`
        // boundary that keeps pagination going.
        results = Array.from({ length: 25 }, (_, i) =>
          makePageResult({ id: String(i + 1), title: `Page ${String(i + 1)}` }),
        );
      } else {
        // Second batch — partial, terminates pagination
        results = [makePageResult({ id: "9001", title: "Last Page" })];
      }
      return Promise.resolve(new Response(JSON.stringify({ results }), { status: 200 }));
    }) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(callCount).toBe(2);
    expect(r.itemsUpserted).toBe(26);
    expectServiceItemCount(ctx.db, "confluence", 26);
  });

  // -------------------------------------------------------------------------
  // Cursor decode: malformed cursor string → treated as null watermark (line 281)
  // -------------------------------------------------------------------------
  test("handles malformed cursor gracefully (falls back to initial sync)", async () => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({ results: [makePageResult()] }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    // A cursor that doesn't match the prefix → decodeCursor returns null → watermarkMs = -1
    const r = await sync.sync(ctx, "garbage-cursor-value");
    expect(r.itemsUpserted).toBe(1);
    // CQL should use the initial-depth variant (no watermark)
    expect(r.cursor).toContain("nimbus-cfl1:");
  });

  // -------------------------------------------------------------------------
  // Cursor with valid watermark → uses incremental CQL (line 284)
  // -------------------------------------------------------------------------
  test("uses incremental CQL when a valid watermark cursor is supplied", async () => {
    const watermark = "2026-04-01T12:00:00.000+0000";
    const cursor = makeWatermarkCursor(watermark);
    const ctx = makeCtx();

    let fetchedUrl = "";
    globalThis.fetch = ((input: SyncTestFetchParams[0]) => {
      fetchedUrl = urlFromFetchInput(input);
      return Promise.resolve(new Response(JSON.stringify({ results: [] }), { status: 200 }));
    }) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    await sync.sync(ctx, cursor);
    // Minutes before now, never a written date-time: that would be read in the account's time zone.
    const cql = new URL(fetchedUrl).searchParams.get("cql") ?? "";
    const minutes = Number(/lastModified >= now\("-(\d+)m"\)/.exec(cql)?.[1]);
    const since = (Date.now() - Date.parse("2026-04-01T12:00:00.000Z")) / 60_000;
    expect(minutes).toBeGreaterThanOrEqual(Math.floor(since));
    expect(minutes).toBeLessThan(since + 15);
  });

  // -------------------------------------------------------------------------
  // maxEdited advances (line 100): multiple pages with newer items
  // -------------------------------------------------------------------------
  test("advances cursor watermark to the newest item when when-fields differ", async () => {
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({
        results: [
          makePageResult({
            id: "A1",
            history: {
              lastUpdated: { when: "2026-06-01T10:00:00.000+0000", by: { accountId: "a" } },
            },
          }),
          makePageResult({
            id: "A2",
            history: {
              lastUpdated: { when: "2026-06-02T10:00:00.000+0000", by: { accountId: "b" } },
            },
          }),
        ],
      }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(2);
    // The cursor must encode a watermark (not null), pointing to the max
    expect(r.cursor).toContain("nimbus-cfl1:");
    // Decode and verify the watermark is the newer one
    const decoded = Buffer.from(r.cursor!.replace("nimbus-cfl1:", ""), "base64url").toString(
      "utf8",
    );
    const obj = JSON.parse(decoded) as { watermark: string };
    expect(obj.watermark).toBe("2026-06-02T10:00:00.000+0000");
  });

  // -------------------------------------------------------------------------
  // Empty results: cursor watermark carries forward (line 237 maxEdited === "")
  // -------------------------------------------------------------------------
  test("carries the previous watermark forward when there are no new results", async () => {
    const prevWatermark = "2026-05-01T00:00:00.000+0000";
    const cursor = makeWatermarkCursor(prevWatermark);
    const ctx = makeCtx();
    globalThis.fetch = makeFetch(200, JSON.stringify({ results: [] })) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, cursor);
    expect(r.itemsUpserted).toBe(0);
    // Cursor should re-encode the same watermark
    const decoded = Buffer.from(r.cursor!.replace("nimbus-cfl1:", ""), "base64url").toString(
      "utf8",
    );
    const obj = JSON.parse(decoded) as { watermark: string };
    expect(obj.watermark).toBe(prevWatermark);
  });

  // -------------------------------------------------------------------------
  // modifiedAt: when field absent → uses syncTime (line 132 opts.syncTime branch)
  // -------------------------------------------------------------------------
  test("uses syncTime as modifiedAt when when field is absent from history", async () => {
    const ctx = makeCtx();
    const before = Date.now();
    globalThis.fetch = makeFetch(
      200,
      JSON.stringify({
        results: [
          {
            type: "page",
            id: "555",
            title: "No Date",
            // history present but no lastUpdated → when === undefined
            history: {},
          },
        ],
      }),
    ) as typeof fetch;

    const sync = createConfluenceSyncable({ ensureConfluenceMcpRunning: async () => {} });
    const r = await sync.sync(ctx, null);
    const after = Date.now();
    expect(r.itemsUpserted).toBe(1);
    const row = ctx.db
      .prepare("SELECT modified_at FROM item WHERE service = 'confluence' LIMIT 1")
      .get() as { modified_at: number } | undefined;
    // modified_at should be approximately now (syncTime fallback)
    expect(row?.modified_at).toBeGreaterThanOrEqual(before);
    expect(row?.modified_at).toBeLessThanOrEqual(after + 100);
  });
});
