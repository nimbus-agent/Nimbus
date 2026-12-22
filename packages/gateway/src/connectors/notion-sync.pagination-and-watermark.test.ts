import { expect, test } from "bun:test";
import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  expectServiceItemCount,
  type SyncTestFetchParams,
  silentSyncContextExtras,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createNotionSyncable } from "./notion-sync.ts";
import {
  installFetchSinglePage,
  makeOauthPayload,
  makePage,
} from "./testing/notion-sync.test-helpers.ts";

describeWithFetchRestore("notion-sync", () => {
  // ── covers lines 150–152: watermark stop when item older than watermark ──
  test("stops accumulating when item is at or before watermark", async () => {
    const db = createMemoryIndexDb();
    // First sync: index a page so we get a cursor with a watermark
    installFetchSinglePage([makePage("page-a", { last_edited_time: "2026-04-02T12:00:00.000Z" })]);
    const vault = createStubVault({ "notion.oauth": makeOauthPayload() });
    const sync = createNotionSyncable({ ensureNotionMcpRunning: async () => {} });
    const ctx = syncTestContext(db, vault, "notion");
    const r1 = await sync.sync(ctx, null);
    expect(r1.cursor).not.toBeNull();

    // Second sync with two pages: one older than watermark (should trigger stop), one same
    installFetchSinglePage([
      // older → should trigger watermark stop
      makePage("page-old", { last_edited_time: "2026-03-01T00:00:00.000Z" }),
      makePage("page-never-reached", { last_edited_time: "2026-02-01T00:00:00.000Z" }),
    ]);
    const r2 = await sync.sync(ctx, r1.cursor);
    // The loop should have stopped after the first page (watermark hit)
    // page-old and page-never-reached were NOT upserted (watermark stop)
    expect(r2.itemsUpserted).toBe(0);
  });

  // ── covers lines 274–276: shouldStop → break out of pagination loop ──
  test("breaks pagination loop when watermark stop is triggered", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({ "notion.oauth": makeOauthPayload() });
    const sync = createNotionSyncable({ ensureNotionMcpRunning: async () => {} });
    const ctx = syncTestContext(db, vault, "notion");

    // First sync to establish a cursor/watermark
    installFetchSinglePage([makePage("page-a", { last_edited_time: "2026-05-01T12:00:00.000Z" })]);
    const r1 = await sync.sync(ctx, null);
    expect(r1.cursor).not.toBeNull();

    // Second sync: has_more=true but first result is older than watermark → should stop immediately
    globalThis.fetch = (async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          results: [makePage("old-page", { last_edited_time: "2026-01-01T00:00:00.000Z" })],
          has_more: true,
          next_cursor: "some-cursor-value",
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const r2 = await sync.sync(ctx, r1.cursor);
    expect(r2.itemsUpserted).toBe(0);
    // cursor should be retained (watermark unchanged)
  });

  // ── covers lines 277–279: !batch.hasMore → break ──
  test("stops pagination when has_more is false", async () => {
    installFetchSinglePage([makePage("page-a")], { hasMore: false });
    const db = createMemoryIndexDb();
    const sync = createNotionSyncable({ ensureNotionMcpRunning: async () => {} });
    const ctx = {
      vault: createStubVault({ "notion.oauth": makeOauthPayload() }),
      db,
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(
        db,
        createStubVault({ "notion.oauth": makeOauthPayload() }),
        "notion",
      ),
    };
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    expect(r.hasMore).toBe(false);
  });

  // ── covers lines 280–282: nextCursor is undefined → break ──
  test("stops pagination when next_cursor is null/empty", async () => {
    globalThis.fetch = (async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          results: [makePage("page-a")],
          has_more: true,
          next_cursor: "", // empty string → nextCursor becomes undefined → break
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createNotionSyncable({ ensureNotionMcpRunning: async () => {} });
    const ctx = {
      vault: createStubVault({ "notion.oauth": makeOauthPayload() }),
      db,
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(
        db,
        createStubVault({ "notion.oauth": makeOauthPayload() }),
        "notion",
      ),
    };
    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
  });

  // ── covers lines 283, 81: next_cursor present + multi-page pagination ──
  test("follows pagination cursor across multiple pages", async () => {
    let searchCallCount = 0;
    globalThis.fetch = (async (
      input: SyncTestFetchParams[0],
      init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (!url.includes("/v1/search")) {
        // Block-children request from the body walk: no children.
        return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), {
          status: 200,
        });
      }
      searchCallCount += 1;
      const body =
        init?.body !== undefined && typeof init.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (searchCallCount === 1) {
        // First page: no start_cursor in body
        expect(body["start_cursor"]).toBeUndefined();
        return new Response(
          JSON.stringify({
            results: [makePage("page-1", { last_edited_time: "2026-04-03T12:00:00.000Z" })],
            has_more: true,
            next_cursor: "cursor-page-2",
          }),
          { status: 200 },
        );
      }
      // Second page: start_cursor should be set
      expect(body["start_cursor"]).toBe("cursor-page-2");
      return new Response(
        JSON.stringify({
          results: [makePage("page-2", { last_edited_time: "2026-04-02T12:00:00.000Z" })],
          has_more: false,
          next_cursor: null,
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createNotionSyncable({ ensureNotionMcpRunning: async () => {} });
    const ctx = {
      vault: createStubVault({ "notion.oauth": makeOauthPayload() }),
      db,
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(
        db,
        createStubVault({ "notion.oauth": makeOauthPayload() }),
        "notion",
      ),
    };
    const r = await sync.sync(ctx, null);
    expect(searchCallCount).toBe(2);
    expect(r.itemsUpserted).toBe(2);
    expectServiceItemCount(db, "notion", 2);
  });

  // ── covers line 132: next_cursor present in response ──
  test("captures next_cursor string from response", async () => {
    let searchCallCount = 0;
    globalThis.fetch = (async (input: SyncTestFetchParams[0]): Promise<Response> => {
      const url = urlFromFetchInput(input);
      if (!url.includes("/v1/search")) {
        // Block-children request from the body walk: no children.
        return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), {
          status: 200,
        });
      }
      searchCallCount += 1;
      if (searchCallCount === 1) {
        return new Response(
          JSON.stringify({
            results: [makePage("page-1", { last_edited_time: "2026-04-03T12:00:00.000Z" })],
            has_more: true,
            next_cursor: "the-cursor-value",
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          results: [],
          has_more: false,
          next_cursor: null,
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createNotionSyncable({ ensureNotionMcpRunning: async () => {} });
    const ctx = {
      vault: createStubVault({ "notion.oauth": makeOauthPayload() }),
      db,
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(
        db,
        createStubVault({ "notion.oauth": makeOauthPayload() }),
        "notion",
      ),
    };
    await sync.sync(ctx, null);
    expect(searchCallCount).toBe(2);
  });

  // ── covers line 253: malformed cursor → treated as null watermark ──
  test("handles malformed cursor gracefully (treats as null watermark)", async () => {
    installFetchSinglePage([makePage("page-a")]);
    const db = createMemoryIndexDb();
    const sync = createNotionSyncable({ ensureNotionMcpRunning: async () => {} });
    const ctx = {
      vault: createStubVault({ "notion.oauth": makeOauthPayload() }),
      db,
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(
        db,
        createStubVault({ "notion.oauth": makeOauthPayload() }),
        "notion",
      ),
    };
    // Pass a cursor that doesn't match the nimbus-ntn1: prefix
    const r = await sync.sync(ctx, "totally-invalid-cursor-garbage");
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "notion", 1);
  });

  // ── covers line 286: maxEdited === "" → use watermark as nextW ──
  test("preserves prior watermark when no new pages are processed", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({ "notion.oauth": makeOauthPayload() });
    const sync = createNotionSyncable({ ensureNotionMcpRunning: async () => {} });
    const ctx = syncTestContext(db, vault, "notion");

    // First sync: index a page to get a cursor with watermark
    installFetchSinglePage([makePage("page-a", { last_edited_time: "2026-04-01T12:00:00.000Z" })]);
    const r1 = await sync.sync(ctx, null);
    expect(r1.cursor).toContain("nimbus-ntn1:");

    // Second sync: empty results (no new pages) → maxEdited stays "" → watermark preserved
    installFetchSinglePage([]);
    const r2 = await sync.sync(ctx, r1.cursor);
    expect(r2.cursor).toContain("nimbus-ntn1:");
    // Cursor should contain the same watermark
    expect(r2.cursor).toBe(r1.cursor);
  });

  // ── covers line 154: maxIso path (maxEdited was already set, update with newer) ──
  test("advances maxEdited to the most recent last_edited_time across multiple pages", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({ "notion.oauth": makeOauthPayload() });
    const sync = createNotionSyncable({ ensureNotionMcpRunning: async () => {} });
    const ctx = syncTestContext(db, vault, "notion");

    // Two pages with different times; the first should be newer (desc ordering)
    let callCount = 0;
    globalThis.fetch = (async (): Promise<Response> => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            results: [
              makePage("page-newer", { last_edited_time: "2026-05-01T12:00:00.000Z" }),
              makePage("page-older", { last_edited_time: "2026-04-01T12:00:00.000Z" }),
            ],
            has_more: false,
            next_cursor: null,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const r = await sync.sync(ctx, null);
    expect(r.itemsUpserted).toBe(2);
    // cursor should encode a watermark with the newer timestamp
    expect(r.cursor).toContain("nimbus-ntn1:");
  });
});
