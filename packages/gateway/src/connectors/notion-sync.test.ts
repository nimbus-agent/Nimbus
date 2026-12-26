import { expect, test } from "bun:test";
import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  EMPTY_NIMBUS_VAULT,
  expectServiceItemCount,
  type SyncTestFetchParams,
  silentSyncContextExtras,
  syncTestContext,
  testConnectorSyncNoop,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { createNotionSyncable } from "./notion-sync.ts";
import {
  installFetchSinglePage,
  makeOauthPayload,
  makePage,
} from "./testing/notion-sync.test-helpers.ts";

describeWithFetchRestore("notion-sync", () => {
  testConnectorSyncNoop(
    "no-op when notion.oauth missing",
    () => createNotionSyncable({ ensureNotionMcpRunning: async () => {} }),
    EMPTY_NIMBUS_VAULT,
  );

  // ── covers line 247–249: getValidNotionAccessToken throws → syncNoopResult ──
  test("no-op when oauth payload is malformed (getValidNotionAccessToken throws)", async () => {
    const db = createMemoryIndexDb();
    // "notion.oauth" present but payload is unparseable JSON
    const vault = createStubVault({ "notion.oauth": "not-valid-json" });
    const sync = createNotionSyncable({ ensureNotionMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, vault, "notion"), null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.itemsDeleted).toBe(0);
    expect(r.cursor).toBeNull();
  });

  test("indexes pages from Notion search and advances cursor", async () => {
    const db = createMemoryIndexDb();
    globalThis.fetch = (async (
      input: SyncTestFetchParams[0],
      init?: SyncTestFetchParams[1],
    ): Promise<Response> => {
      const u = urlFromFetchInput(input);
      expect(u).toContain("api.notion.com/v1/search");
      const body =
        init?.body !== undefined && typeof init.body === "string" ? JSON.parse(init.body) : {};
      expect(body.filter?.value).toBe("page");
      return new Response(
        JSON.stringify({
          results: [
            {
              object: "page",
              id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
              last_edited_time: "2026-04-01T12:00:00.000Z",
              created_by: { object: "user", id: "notion-user-abc" },
              properties: {
                title: {
                  type: "title",
                  title: [{ type: "text", text: { content: "Hello" } }],
                },
              },
            },
          ],
          has_more: false,
          next_cursor: null,
        }),
        { status: 200 },
      );
    }) as typeof fetch;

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
    expect(r.cursor).toContain("nimbus-ntn1:");
    expectServiceItemCount(db, "notion", 1);
    const row = db.prepare("SELECT author_id FROM item WHERE service = 'notion' LIMIT 1").get() as
      | { author_id: string | null }
      | undefined;
    expect(row?.author_id).not.toBeNull();
  });

  // ── covers lines 109–111 (429), 113–114 (non-ok status) and 117–121 (unparseable body) ──
  test.each([
    ["HTTP 429 rate-limited response", 429, "", "rate limited"],
    ["non-ok HTTP response", 500, "Internal Server Error", "Notion sync HTTP 500"],
    ["invalid JSON response body", 200, "not json at all!!!", "invalid JSON"],
  ])("throws on %s", async (_label, status, body, expectedMessage) => {
    globalThis.fetch = (async (): Promise<Response> => {
      return new Response(body, { status });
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
    await expect(sync.sync(ctx, null)).rejects.toThrow(expectedMessage);
  });

  // ── covers lines 122–124: valid JSON but not a record (e.g. array) ──
  test("throws when response JSON is not a record", async () => {
    globalThis.fetch = (async (): Promise<Response> => {
      return new Response(JSON.stringify([1, 2, 3]), { status: 200 });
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
    await expect(sync.sync(ctx, null)).rejects.toThrow("invalid response");
  });

  // ── covers lines 126–128: missing results field ──
  test("throws when results field is missing", async () => {
    globalThis.fetch = (async (): Promise<Response> => {
      return new Response(JSON.stringify({ has_more: false }), { status: 200 });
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
    await expect(sync.sync(ctx, null)).rejects.toThrow("missing results");
  });

  // ── covers lines 177–179: non-record item in results → skipped ──
  test("skips non-record items in results", async () => {
    installFetchSinglePage([null, "string", 42, makePage("page-id-001")]);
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
    // Only the valid page should be indexed; nulls/strings/numbers skipped
    expect(r.itemsUpserted).toBe(1);
    expectServiceItemCount(db, "notion", 1);
  });

  // ── covers lines 180–181: object !== "page" → skipped ──
  test("skips items whose object field is not 'page'", async () => {
    installFetchSinglePage([
      { object: "database", id: "db-001", last_edited_time: "2026-04-01T12:00:00.000Z" },
      { object: "block", id: "blk-001", last_edited_time: "2026-04-01T12:00:00.000Z" },
      makePage("page-id-001"),
    ]);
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

  // ── covers lines 183–185: missing/empty id → skipped ──
  test("skips pages with missing or empty id", async () => {
    installFetchSinglePage([
      { object: "page", last_edited_time: "2026-04-01T12:00:00.000Z" }, // no id
      { object: "page", id: "", last_edited_time: "2026-04-01T12:00:00.000Z" }, // empty id
      makePage("valid-page-id"),
    ]);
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

  // ── covers lines 147–149: edited undefined/empty → watermark returns "continue" ──
  test("processes pages with missing last_edited_time using syncTime as modifiedAt", async () => {
    installFetchSinglePage([
      { object: "page", id: "page-no-time" }, // no last_edited_time
      { object: "page", id: "page-empty-time", last_edited_time: "" }, // empty
    ]);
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
    // Both pages have no time → neither advances maxEdited, both should still upsert
    expect(r.itemsUpserted).toBe(2);
    expectServiceItemCount(db, "notion", 2);
  });

  // ── covers line 161–164: created_by missing or no notionUserId → authorId null ──
  test("indexes pages with missing or invalid created_by as null author", async () => {
    installFetchSinglePage([
      {
        object: "page",
        id: "page-no-created-by",
        last_edited_time: "2026-04-01T12:00:00.000Z",
        // no created_by
      },
      {
        object: "page",
        id: "page-non-user-created-by",
        last_edited_time: "2026-04-01T12:00:00.000Z",
        created_by: { object: "bot", id: "bot-id" }, // object != "user"
      },
      {
        object: "page",
        id: "page-empty-user-id",
        last_edited_time: "2026-04-01T12:00:00.000Z",
        created_by: { object: "user", id: "" }, // empty id
      },
    ]);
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
    expect(r.itemsUpserted).toBe(3);
    const rows = db
      .prepare("SELECT author_id FROM item WHERE service = 'notion' ORDER BY external_id")
      .all() as Array<{ author_id: string | null }>;
    for (const row of rows) {
      expect(row.author_id).toBeNull();
    }
  });

  // ── covers line 193: edited is present → use isoMs(edited) as modifiedAt ──
  // ── covers line 204: modifiedAt is finite → uses it directly ──
  test("uses last_edited_time as modifiedAt when present", async () => {
    const editedTime = "2026-04-01T12:00:00.000Z";
    installFetchSinglePage([makePage("page-with-time", { last_edited_time: editedTime })]);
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
    const row = db
      .prepare("SELECT modified_at FROM item WHERE service = 'notion' LIMIT 1")
      .get() as { modified_at: number };
    expect(row.modified_at).toBe(new Date(editedTime).getTime());
  });
});
