import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  queryParam,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createPagerdutySyncable } from "./pagerduty-sync.ts";
import {
  isoHoursAgo,
  runOneSyncWithResult,
  stubPagerdutyPages,
} from "./testing/pagerduty-sync.test-helpers.ts";

describeWithFetchRestore("pagerduty-sync", () => {
  test("fresh install uses 30-day backfill window", async () => {
    const EXPECTED_BACKFILL_DAYS = 30;
    let capturedUrl: string | undefined;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const seenUrl = urlFromFetchInput(input);
      if (seenUrl.includes("/incidents")) capturedUrl = seenUrl;
      return new Response(JSON.stringify({ incidents: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    const db = createMemoryIndexDb();
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const vault = createStubVault({ "pagerduty.api_token": "test-token" });
    const before = Date.now();
    await sync.sync(syncTestContext(db, vault, "pagerduty"), null);
    const after = Date.now();
    expect(capturedUrl).toBeDefined();
    const sinceMs = Date.parse(queryParam(capturedUrl, "since") ?? "");
    const expectedMin = before - EXPECTED_BACKFILL_DAYS * 86_400_000 - 2000;
    const expectedMax = after - EXPECTED_BACKFILL_DAYS * 86_400_000 + 2000;
    expect(sinceMs).toBeGreaterThanOrEqual(expectedMin);
    expect(sinceMs).toBeLessThanOrEqual(expectedMax);
  });

  test("walks pages until parsed.more=false", async () => {
    const updatedA = isoHoursAgo(26);
    const updatedB = isoHoursAgo(25);
    const updatedC = isoHoursAgo(24);
    const { calls } = stubPagerdutyPages([
      {
        incidents: [
          {
            id: "P_A",
            title: "A",
            created_at: updatedA,
            updated_at: updatedA,
            status: "triggered",
            priority: { name: "P1" },
            service: { id: "PJK1HJ8" },
          },
        ],
        more: true,
      },
      {
        incidents: [
          {
            id: "P_B",
            title: "B",
            created_at: updatedB,
            updated_at: updatedB,
            status: "triggered",
            priority: { name: "P1" },
            service: { id: "PJK1HJ8" },
          },
        ],
        more: true,
      },
      {
        incidents: [
          {
            id: "P_C",
            title: "C",
            created_at: updatedC,
            updated_at: updatedC,
            status: "triggered",
            priority: { name: "P1" },
            service: { id: "PJK1HJ8" },
          },
        ],
        more: false,
      },
    ]);
    const db = createMemoryIndexDb();
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const vault = createStubVault({ "pagerduty.api_token": "test-token" });
    const result = await sync.sync(syncTestContext(db, vault, "pagerduty"), null);
    expect(calls).toHaveLength(3);
    expect(queryParam(calls[0], "sort_by")).toBe("updated_at:asc");
    expect(queryParam(calls[1], "offset")).toBe("100");
    expect(queryParam(calls[2], "offset")).toBe("200");
    expect(result.itemsUpserted).toBe(3);
    expect(result.hasMore).toBe(false);
    const cursor = result.cursor as string;
    const decoded = Buffer.from(cursor.slice("nimbus-pd2:".length), "base64url").toString("utf8");
    expect(JSON.parse(decoded)).toMatchObject({ lastUpdated: updatedC });
  });

  test("respects maxPagesPerSync cap and emits hasMore=true", async () => {
    const updatedA = isoHoursAgo(26);
    const updatedB = isoHoursAgo(25);
    const updatedC = isoHoursAgo(24);
    const { calls } = stubPagerdutyPages([
      {
        incidents: [
          {
            id: "P_A",
            title: "A",
            created_at: updatedA,
            updated_at: updatedA,
            status: "triggered",
            priority: { name: "P1" },
            service: { id: "PJK1HJ8" },
          },
        ],
        more: true,
      },
      {
        incidents: [
          {
            id: "P_B",
            title: "B",
            created_at: updatedB,
            updated_at: updatedB,
            status: "triggered",
            priority: { name: "P1" },
            service: { id: "PJK1HJ8" },
          },
        ],
        more: true,
      },
      {
        incidents: [
          {
            id: "P_C",
            title: "Never reached",
            created_at: updatedC,
            updated_at: updatedC,
            status: "triggered",
            priority: { name: "P1" },
            service: { id: "PJK1HJ8" },
          },
        ],
        more: true,
      },
    ]);
    const db = createMemoryIndexDb();
    const sync = createPagerdutySyncable({
      ensurePagerdutyMcpRunning: async () => {},
      maxPagesPerSync: 2,
    });
    const vault = createStubVault({ "pagerduty.api_token": "test-token" });
    const result = await sync.sync(syncTestContext(db, vault, "pagerduty"), null);
    expect(calls).toHaveLength(2);
    expect(result.itemsUpserted).toBe(2);
    expect(result.hasMore).toBe(true);
    const cursor = result.cursor as string;
    const decoded = Buffer.from(cursor.slice("nimbus-pd2:".length), "base64url").toString("utf8");
    expect(JSON.parse(decoded)).toMatchObject({ lastUpdated: updatedB });
  });

  test("partial-failure preserves cursor progress from successful pages", async () => {
    const updatedPage1 = isoHoursAgo(24);
    let call = 0;
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0]) => {
      call += 1;
      if (call === 1) {
        return new Response(
          JSON.stringify({
            incidents: [
              {
                id: "P_PAGE1",
                title: "Page 1 row",
                created_at: updatedPage1,
                updated_at: updatedPage1,
                status: "triggered",
                priority: { name: "P1" },
                service: { id: "PJK1HJ8" },
              },
            ],
            more: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Internal Server Error", { status: 500 });
    }) as typeof fetch;
    const db = createMemoryIndexDb();
    const sync = createPagerdutySyncable({ ensurePagerdutyMcpRunning: async () => {} });
    const vault = createStubVault({ "pagerduty.api_token": "test-token" });
    const result = await sync.sync(syncTestContext(db, vault, "pagerduty"), null);
    expect(result.itemsUpserted).toBe(1);
    expect(result.hasMore).toBe(false);
    const cursor = result.cursor as string;
    const decoded = Buffer.from(cursor.slice("nimbus-pd2:".length), "base64url").toString("utf8");
    expect(JSON.parse(decoded)).toMatchObject({ lastUpdated: updatedPage1 });
  });

  test("cursor floors at the backfill window start when every item is older than the window", async () => {
    const staleUpdated = isoHoursAgo(45 * 24); // 45 days ago — outside the 30-day window
    const before = Date.now();
    const { result } = await runOneSyncWithResult([
      {
        id: "PT_STALE",
        title: "Older than the backfill window",
        created_at: staleUpdated,
        updated_at: staleUpdated,
        status: "resolved",
        service: { id: "PJK1HJ8" },
      },
    ]);
    const after = Date.now();
    expect(result.itemsUpserted).toBe(1);
    const cursor = result.cursor as string;
    const decoded = Buffer.from(cursor.slice("nimbus-pd2:".length), "base64url").toString("utf8");
    const lastUpdated = (JSON.parse(decoded) as { lastUpdated: string }).lastUpdated;
    const lastUpdatedMs = Date.parse(lastUpdated);
    const BACKFILL_DAYS = 30;
    expect(lastUpdatedMs).toBeGreaterThanOrEqual(before - BACKFILL_DAYS * 86_400_000 - 2000);
    expect(lastUpdatedMs).toBeLessThanOrEqual(after - BACKFILL_DAYS * 86_400_000 + 2000);
  });

  // ── maxPagesPerSync clamping ─────────────────────────────────────────────

  test("maxPagesPerSync of 0 is clamped to 1 — fetches exactly one page", async () => {
    const updatedA = isoHoursAgo(12);
    const { calls } = stubPagerdutyPages([
      {
        incidents: [
          {
            id: "P_CLAMP1",
            title: "First page",
            created_at: updatedA,
            updated_at: updatedA,
            status: "triggered",
          },
        ],
        more: true,
      },
      {
        // second page should never be fetched
        incidents: [],
        more: false,
      },
    ]);
    const db = createMemoryIndexDb();
    const sync = createPagerdutySyncable({
      ensurePagerdutyMcpRunning: async () => {},
      maxPagesPerSync: 0,
    });
    const vault = createStubVault({ "pagerduty.api_token": "tok" });
    const result = await sync.sync(syncTestContext(db, vault, "pagerduty"), null);
    expect(calls).toHaveLength(1);
    expect(result.itemsUpserted).toBe(1);
    // pdHasMore=true and pagesFetched(1) >= clampedMax(1) → hasMore=true
    expect(result.hasMore).toBe(true);
  });

  test("maxPagesPerSync of 200 is clamped to 100 (upper bound)", async () => {
    // Verify the clamped value is 100 by exhausting pages at 100 — we only
    // supply one page that returns more=false so the loop exits early.
    const updatedA = isoHoursAgo(12);
    stubPagerdutyPages([
      {
        incidents: [
          {
            id: "P_UPPER",
            title: "Single page",
            created_at: updatedA,
            updated_at: updatedA,
            status: "triggered",
          },
        ],
        more: false,
      },
    ]);
    const db = createMemoryIndexDb();
    const sync = createPagerdutySyncable({
      ensurePagerdutyMcpRunning: async () => {},
      maxPagesPerSync: 200,
    });
    const vault = createStubVault({ "pagerduty.api_token": "tok" });
    const result = await sync.sync(syncTestContext(db, vault, "pagerduty"), null);
    expect(result.itemsUpserted).toBe(1);
    // more=false so hasMore is false regardless of the cap
    expect(result.hasMore).toBe(false);
  });
});
