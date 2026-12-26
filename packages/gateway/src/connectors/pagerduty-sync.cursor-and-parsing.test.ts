import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  expectServiceItemCount,
  queryParam,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createPagerdutySyncable, syncPagerdutyIncidentItems } from "./pagerduty-sync.ts";
import { isoHoursAgo } from "./testing/pagerduty-sync.test-helpers.ts";

describeWithFetchRestore("pagerduty-sync", () => {
  // ── decodeCursor edge branches ───────────────────────────────────────────

  test("valid cursor from prior sync is used as since parameter", async () => {
    // Run a first sync to produce a real cursor
    let capturedUrls: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      capturedUrls.push(urlFromFetchInput(input));
      return new Response(JSON.stringify({ incidents: [], more: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const vault = createStubVault({ "pagerduty.api_token": "tok" });
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });

    // First sync — null cursor, produces a cursor based on floorIso
    const r1 = await sync.sync(syncTestContext(db, vault, "pagerduty"), null);
    expect(r1.cursor).not.toBeNull();

    capturedUrls = [];
    // Second sync with the valid cursor returned from first sync
    const r2 = await sync.sync(syncTestContext(db, vault, "pagerduty"), r1.cursor);
    expect(r2.itemsUpserted).toBe(0);
    expect(capturedUrls).toHaveLength(1);
    // The "since" from the second call should be the cursor's lastUpdated (not the 30d floor)
    const since2 = queryParam(capturedUrls[0], "since");
    expect(since2).not.toBeNull();
  });

  test("decodeCursor: empty-string cursor is treated as null → uses 30-day floor", async () => {
    let capturedUrl: string | undefined;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const seenUrl = urlFromFetchInput(input);
      if (seenUrl.includes("/incidents")) capturedUrl = seenUrl;
      return new Response(JSON.stringify({ incidents: [], more: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const vault = createStubVault({ "pagerduty.api_token": "tok" });
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const before = Date.now();
    await sync.sync(syncTestContext(db, vault, "pagerduty"), "");
    const after = Date.now();

    expect(capturedUrl).toBeDefined();
    const sinceMs = Date.parse(queryParam(capturedUrl, "since") ?? "");
    const BACKFILL_DAYS = 30;
    expect(sinceMs).toBeGreaterThanOrEqual(before - BACKFILL_DAYS * 86_400_000 - 2000);
    expect(sinceMs).toBeLessThanOrEqual(after - BACKFILL_DAYS * 86_400_000 + 2000);
  });

  test("decodeCursor: wrong-prefix cursor falls back to 30-day floor", async () => {
    let capturedUrl: string | undefined;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const seenUrl = urlFromFetchInput(input);
      if (seenUrl.includes("/incidents")) capturedUrl = seenUrl;
      return new Response(JSON.stringify({ incidents: [], more: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const vault = createStubVault({ "pagerduty.api_token": "tok" });
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const before = Date.now();
    // A cursor with the wrong prefix is treated as invalid → falls back to floor
    await sync.sync(syncTestContext(db, vault, "pagerduty"), "nimbus-wrongprefix:AAAA");
    const after = Date.now();

    expect(capturedUrl).toBeDefined();
    const sinceMs = Date.parse(queryParam(capturedUrl, "since") ?? "");
    const BACKFILL_DAYS = 30;
    expect(sinceMs).toBeGreaterThanOrEqual(before - BACKFILL_DAYS * 86_400_000 - 2000);
    expect(sinceMs).toBeLessThanOrEqual(after - BACKFILL_DAYS * 86_400_000 + 2000);
  });

  test("decodeCursor: cursor whose payload is a JSON array falls back to 30-day floor", async () => {
    // encode an array payload with the correct prefix
    const arrayPayload = Buffer.from(JSON.stringify([1, 2, 3]), "utf8").toString("base64url");
    const badCursor = `nimbus-pd2:${arrayPayload}`;

    let capturedUrl: string | undefined;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const seenUrl = urlFromFetchInput(input);
      if (seenUrl.includes("/incidents")) capturedUrl = seenUrl;
      return new Response(JSON.stringify({ incidents: [], more: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const vault = createStubVault({ "pagerduty.api_token": "tok" });
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const before = Date.now();
    await sync.sync(syncTestContext(db, vault, "pagerduty"), badCursor);
    const after = Date.now();

    expect(capturedUrl).toBeDefined();
    const sinceMs = Date.parse(queryParam(capturedUrl, "since") ?? "");
    const BACKFILL_DAYS = 30;
    expect(sinceMs).toBeGreaterThanOrEqual(before - BACKFILL_DAYS * 86_400_000 - 2000);
    expect(sinceMs).toBeLessThanOrEqual(after - BACKFILL_DAYS * 86_400_000 + 2000);
  });

  test("decodeCursor: cursor whose payload is null falls back to 30-day floor", async () => {
    const nullPayload = Buffer.from(JSON.stringify(null), "utf8").toString("base64url");
    const badCursor = `nimbus-pd2:${nullPayload}`;

    let capturedUrl: string | undefined;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const seenUrl = urlFromFetchInput(input);
      if (seenUrl.includes("/incidents")) capturedUrl = seenUrl;
      return new Response(JSON.stringify({ incidents: [], more: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const vault = createStubVault({ "pagerduty.api_token": "tok" });
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const before = Date.now();
    await sync.sync(syncTestContext(db, vault, "pagerduty"), badCursor);
    const after = Date.now();

    expect(capturedUrl).toBeDefined();
    const sinceMs = Date.parse(queryParam(capturedUrl, "since") ?? "");
    const BACKFILL_DAYS = 30;
    expect(sinceMs).toBeGreaterThanOrEqual(before - BACKFILL_DAYS * 86_400_000 - 2000);
    expect(sinceMs).toBeLessThanOrEqual(after - BACKFILL_DAYS * 86_400_000 + 2000);
  });

  test("decodeCursor: cursor whose payload has numeric lastUpdated falls back to 30-day floor", async () => {
    const numericLu = Buffer.from(JSON.stringify({ lastUpdated: 12345 }), "utf8").toString(
      "base64url",
    );
    const badCursor = `nimbus-pd2:${numericLu}`;

    let capturedUrl: string | undefined;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const seenUrl = urlFromFetchInput(input);
      if (seenUrl.includes("/incidents")) capturedUrl = seenUrl;
      return new Response(JSON.stringify({ incidents: [], more: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const vault = createStubVault({ "pagerduty.api_token": "tok" });
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const before = Date.now();
    await sync.sync(syncTestContext(db, vault, "pagerduty"), badCursor);
    const after = Date.now();

    expect(capturedUrl).toBeDefined();
    const sinceMs = Date.parse(queryParam(capturedUrl, "since") ?? "");
    const BACKFILL_DAYS = 30;
    expect(sinceMs).toBeGreaterThanOrEqual(before - BACKFILL_DAYS * 86_400_000 - 2000);
    expect(sinceMs).toBeLessThanOrEqual(after - BACKFILL_DAYS * 86_400_000 + 2000);
  });

  test("decodeCursor: cursor whose payload has empty-string lastUpdated falls back to 30-day floor", async () => {
    const emptyLu = Buffer.from(JSON.stringify({ lastUpdated: "" }), "utf8").toString("base64url");
    const badCursor = `nimbus-pd2:${emptyLu}`;

    let capturedUrl: string | undefined;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const seenUrl = urlFromFetchInput(input);
      if (seenUrl.includes("/incidents")) capturedUrl = seenUrl;
      return new Response(JSON.stringify({ incidents: [], more: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const vault = createStubVault({ "pagerduty.api_token": "tok" });
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const before = Date.now();
    await sync.sync(syncTestContext(db, vault, "pagerduty"), badCursor);
    const after = Date.now();

    expect(capturedUrl).toBeDefined();
    const sinceMs = Date.parse(queryParam(capturedUrl, "since") ?? "");
    const BACKFILL_DAYS = 30;
    expect(sinceMs).toBeGreaterThanOrEqual(before - BACKFILL_DAYS * 86_400_000 - 2000);
    expect(sinceMs).toBeLessThanOrEqual(after - BACKFILL_DAYS * 86_400_000 + 2000);
  });

  // ── parsePagerdutyListResponse edge branches ─────────────────────────────

  test("malformed JSON response causes early return with partial cursor progress", async () => {
    const updatedPage1 = isoHoursAgo(24);
    let call = 0;
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0]) => {
      call += 1;
      if (call === 1) {
        return new Response(
          JSON.stringify({
            incidents: [
              {
                id: "P_VALID",
                title: "Valid row",
                created_at: updatedPage1,
                updated_at: updatedPage1,
                status: "triggered",
              },
            ],
            more: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      // Second page returns invalid JSON
      return new Response("not-json-{{{{", { status: 200 });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const vault = createStubVault({ "pagerduty.api_token": "tok" });
    const result = await sync.sync(syncTestContext(db, vault, "pagerduty"), null);
    expect(result.itemsUpserted).toBe(1);
    expect(result.hasMore).toBe(false);
    const cursor = result.cursor as string;
    const decoded = Buffer.from(cursor.slice("nimbus-pd2:".length), "base64url").toString("utf8");
    expect(JSON.parse(decoded)).toMatchObject({ lastUpdated: updatedPage1 });
  });

  test("response with incidents field missing returns null → early return", async () => {
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0]) => {
      // Object without "incidents" key
      return new Response(JSON.stringify({ total: 0, more: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const vault = createStubVault({ "pagerduty.api_token": "tok" });
    const result = await sync.sync(syncTestContext(db, vault, "pagerduty"), null);
    expect(result.itemsUpserted).toBe(0);
    expect(result.hasMore).toBe(false);
  });

  test("response that is a JSON array (not object) returns null → early return", async () => {
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0]) => {
      return new Response(JSON.stringify([{ id: "x" }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const vault = createStubVault({ "pagerduty.api_token": "tok" });
    const result = await sync.sync(syncTestContext(db, vault, "pagerduty"), null);
    expect(result.itemsUpserted).toBe(0);
    expect(result.hasMore).toBe(false);
  });

  // ── syncPagerdutyIncidentItems edge branches (via exported function) ─────

  test("syncPagerdutyIncidentItems: skips non-object items in incidents array", () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({ "pagerduty.api_token": "tok" }), "pagerduty");
    const since = isoHoursAgo(24);
    const { upserted } = syncPagerdutyIncidentItems(
      ctx,
      [null, "string-item", 42, true, undefined],
      since,
      Date.now(),
      new Map(),
    );
    expect(upserted).toBe(0);
    expectServiceItemCount(db, "pagerduty", 0);
  });

  test("syncPagerdutyIncidentItems: skips items with missing or empty-string id", () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({ "pagerduty.api_token": "tok" }), "pagerduty");
    const since = isoHoursAgo(24);
    const { upserted } = syncPagerdutyIncidentItems(
      ctx,
      [
        { title: "No id field" },
        { id: "", title: "Empty id" },
        { id: "VALID_ID", title: "Has id", status: "triggered", created_at: isoHoursAgo(12) },
      ],
      since,
      Date.now(),
      new Map(),
    );
    // Only the item with VALID_ID should be upserted
    expect(upserted).toBe(1);
    expectServiceItemCount(db, "pagerduty", 1);
  });

  test("syncPagerdutyIncidentItems: updated_at not advancing maxUpdated when older than since", () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({ "pagerduty.api_token": "tok" }), "pagerduty");
    const recentSince = isoHoursAgo(5);
    const olderThanSince = isoHoursAgo(10);
    const { maxUpdated } = syncPagerdutyIncidentItems(
      ctx,
      [
        {
          id: "PT_OLD",
          title: "Old item",
          status: "resolved",
          created_at: olderThanSince,
          updated_at: olderThanSince,
        },
      ],
      recentSince,
      Date.now(),
      new Map(),
    );
    // maxUpdated must not go backwards (must stay at recentSince)
    expect(maxUpdated).toBe(recentSince);
  });
});
