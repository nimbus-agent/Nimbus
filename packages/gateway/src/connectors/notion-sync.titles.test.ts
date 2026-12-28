import { expect, test } from "bun:test";
import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  silentSyncContextExtras,
} from "./connector-sync-test-helpers.ts";
import { createNotionSyncable } from "./notion-sync.ts";
import {
  installFetchSinglePage,
  makeOauthPayload,
  makePage,
} from "./testing/notion-sync.test-helpers.ts";

describeWithFetchRestore("notion-sync", () => {
  // ── covers line 63: properties is not a record → returns "Untitled" ──
  test("uses 'Untitled' when properties is not a record", async () => {
    installFetchSinglePage([
      {
        object: "page",
        id: "page-no-props",
        last_edited_time: "2026-04-01T12:00:00.000Z",
        properties: null, // not a record
      },
      {
        object: "page",
        id: "page-arr-props",
        last_edited_time: "2026-04-01T12:00:00.000Z",
        properties: [1, 2, 3], // array, not a record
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
    expect(r.itemsUpserted).toBe(2);
    const rows = db
      .prepare("SELECT title FROM item WHERE service = 'notion' ORDER BY title")
      .all() as Array<{ title: string }>;
    for (const row of rows) {
      expect(row.title).toBe("Untitled");
    }
  });

  // ── covers lines 67–70: title extraction iterates values; fallback Untitled ──
  test("uses 'Untitled' when no property has type='title'", async () => {
    installFetchSinglePage([
      makePage("page-no-title-prop", {
        properties: {
          status: { type: "select", select: { name: "Done" } },
          number: { type: "number", number: 42 },
        },
      }),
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
    await sync.sync(ctx, null);
    const row = db.prepare("SELECT title FROM item WHERE service = 'notion' LIMIT 1").get() as {
      title: string;
    };
    expect(row.title).toBe("Untitled");
  });

  // ── covers line 54: property type is not 'title' → returns null ──
  test("skips property values with type != 'title' when extracting title", async () => {
    installFetchSinglePage([
      makePage("page-title-not-first", {
        properties: {
          desc: { type: "rich_text", rich_text: [] },
          name: {
            type: "title",
            title: [{ type: "text", text: { content: "My Title" } }],
          },
        },
      }),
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
    await sync.sync(ctx, null);
    const row = db.prepare("SELECT title FROM item WHERE service = 'notion' LIMIT 1").get() as {
      title: string;
    };
    expect(row.title).toBe("My Title");
  });

  // ── covers lines 28–29: titleArr not array → returns [] ──
  test("handles non-array title rich text (returns empty title → Untitled)", async () => {
    installFetchSinglePage([
      makePage("page-string-title", {
        properties: {
          title: { type: "title", title: "not-an-array" },
        },
      }),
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
    await sync.sync(ctx, null);
    const row = db.prepare("SELECT title FROM item WHERE service = 'notion' LIMIT 1").get() as {
      title: string;
    };
    expect(row.title).toBe("Untitled");
  });

  // ── covers line 34: non-record item in title array → continue ──
  test("skips non-record items inside title rich-text array", async () => {
    installFetchSinglePage([
      makePage("page-mixed-title", {
        properties: {
          title: {
            type: "title",
            title: [
              null, // non-record → skip
              "a string", // non-record → skip
              { type: "text", text: { content: "Actual Title" } }, // valid
            ],
          },
        },
      }),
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
    await sync.sync(ctx, null);
    const row = db.prepare("SELECT title FROM item WHERE service = 'notion' LIMIT 1").get() as {
      title: string;
    };
    expect(row.title).toBe("Actual Title");
  });

  // ── covers line 37: rich-text item type !== "text" → continue ──
  test("skips rich-text items with type != text", async () => {
    installFetchSinglePage([
      makePage("page-mention-title", {
        properties: {
          title: {
            type: "title",
            title: [
              { type: "mention", mention: { user: {} } }, // not "text" → skip
              { type: "text", text: { content: "Real Part" } },
            ],
          },
        },
      }),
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
    await sync.sync(ctx, null);
    const row = db.prepare("SELECT title FROM item WHERE service = 'notion' LIMIT 1").get() as {
      title: string;
    };
    expect(row.title).toBe("Real Part");
  });

  // ── covers lines 41–42: text field missing or content is empty/undefined ──
  test("skips rich-text items with missing or empty content", async () => {
    installFetchSinglePage([
      makePage("page-empty-content", {
        properties: {
          title: {
            type: "title",
            title: [
              { type: "text" }, // no text field → tx undefined → c undefined → skip
              { type: "text", text: null }, // text is null → tx undefined → skip
              { type: "text", text: { content: "" } }, // empty string → skip
              { type: "text", text: { content: "Valid" } },
            ],
          },
        },
      }),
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
    await sync.sync(ctx, null);
    const row = db.prepare("SELECT title FROM item WHERE service = 'notion' LIMIT 1").get() as {
      title: string;
    };
    expect(row.title).toBe("Valid");
  });

  // ── covers line 51: titleFromNotionPropertyValue with non-record val → null ──
  test("skips non-record property values when extracting title", async () => {
    installFetchSinglePage([
      makePage("page-null-prop-val", {
        properties: {
          someField: null, // non-record → titleFromNotionPropertyValue returns null
          title: {
            type: "title",
            title: [{ type: "text", text: { content: "Found" } }],
          },
        },
      }),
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
    await sync.sync(ctx, null);
    const row = db.prepare("SELECT title FROM item WHERE service = 'notion' LIMIT 1").get() as {
      title: string;
    };
    expect(row.title).toBe("Found");
  });

  // ── covers line 200: title longer than 512 chars gets truncated ──
  test("truncates titles longer than 512 characters", async () => {
    const longTitle = "A".repeat(600);
    installFetchSinglePage([
      makePage("page-long-title", {
        properties: {
          title: {
            type: "title",
            title: [{ type: "text", text: { content: longTitle } }],
          },
        },
      }),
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
    await sync.sync(ctx, null);
    const row = db.prepare("SELECT title FROM item WHERE service = 'notion' LIMIT 1").get() as {
      title: string;
    };
    expect(row.title).toHaveLength(512);
    expect(row.title).toBe("A".repeat(512));
  });

  // ── covers multi-rich-text join (concatenation) ──
  test("concatenates multiple rich-text parts in title", async () => {
    installFetchSinglePage([
      makePage("page-multi-text", {
        properties: {
          title: {
            type: "title",
            title: [
              { type: "text", text: { content: "Hello" } },
              { type: "text", text: { content: " " } },
              { type: "text", text: { content: "World" } },
            ],
          },
        },
      }),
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
    await sync.sync(ctx, null);
    const row = db.prepare("SELECT title FROM item WHERE service = 'notion' LIMIT 1").get() as {
      title: string;
    };
    expect(row.title).toBe("Hello World");
  });
});
