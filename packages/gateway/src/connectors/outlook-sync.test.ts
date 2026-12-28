import { afterEach, describe, expect, test } from "bun:test";
import { itemPrimaryKey } from "../index/item-store.ts";
import {
  createOAuthConnectorTestSetup,
  expectPrefixedCursorCodecRoundTrip,
  registerGlobalFetchRestore,
  requestUrlString,
} from "../testing/bun-test-support.ts";
import {
  createOutlookSyncable,
  decodeOutlookSyncCursor,
  encodeOutlookSyncCursor,
  type OutlookSyncCursorV2,
} from "./outlook-sync.ts";
import {
  deltaResponse,
  type FetchInput,
  withEmptyCalendar,
} from "./testing/outlook-sync.test-helpers.ts";

describe("Outlook sync cursor codec", () => {
  test("round-trip", () => {
    const samples: OutlookSyncCursorV2[] = [
      { v: 2, mail: { nextUrl: null } },
      {
        v: 2,
        mail: {
          nextUrl:
            "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=a",
        },
      },
      {
        v: 2,
        mail: { nextUrl: null },
        calendar: {
          nextUrl: "https://graph.microsoft.com/v1.0/me/calendarView/delta?$skiptoken=c",
          windowStart: 5,
          draining: true,
          checkedAt: 6,
        },
      },
      {
        v: 2,
        mail: { nextUrl: "x" },
        calendar: { nextUrl: null, windowStart: 5, checkedAt: 6, retryAt: 7 },
      },
      { v: 2, mail: { nextUrl: null }, calendar: { nextUrl: "d", windowStart: 1 } },
    ];
    expectPrefixedCursorCodecRoundTrip(
      samples,
      encodeOutlookSyncCursor,
      decodeOutlookSyncCursor,
      "nimbus-outl4:",
    );
  });
});

describe("createOutlookSyncable", () => {
  registerGlobalFetchRestore(afterEach);

  // ── existing smoke test ───────────────────────────────────────────────────
  test("indexes messages from delta page", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return new Response(
          JSON.stringify({
            value: [
              {
                id: "m1",
                subject: "Hi",
                bodyPreview: "Hello",
                lastModifiedDateTime: "2024-05-01T10:00:00Z",
                webLink: "https://outlook.office.com/m1",
                from: {
                  emailAddress: { name: "Sender", address: "sender@example.com" },
                },
              },
            ],
            "@odata.deltaLink":
              "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?token=z",
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    const r = await syncable.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    expect(r.hasMore).toBe(false);

    const row = db
      .query("SELECT service, type, author_id FROM item WHERE id = ?")
      .get(itemPrimaryKey("outlook", "m1")) as
      | { service: string; type: string; author_id: string | null }
      | undefined;
    expect(row?.service).toBe("outlook");
    expect(row?.type).toBe("email");
    expect(row?.author_id).not.toBeNull();
  });

  // ── L93: null cursor → no delta decode, uses initial URL ─────────────────
  test("null cursor triggers initial sync URL (not nextUrl)", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    const capturedUrls: string[] = [];
    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      capturedUrls.push(url);
      if (url.includes("/messages/delta")) {
        return deltaResponse([]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    await syncable.sync(ctx, null);

    // Should have hit the initial /me/mailFolders/inbox/messages/delta URL
    expect(capturedUrls.some((u) => u.includes("/me/mailFolders/inbox/messages/delta?$top="))).toBe(
      true,
    );
  });

  // ── L93: empty-string cursor → treated same as null (no decode) ──────────
  test("empty-string cursor triggers initial sync URL", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    const capturedUrls: string[] = [];
    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      capturedUrls.push(url);
      if (url.includes("/messages/delta")) {
        return deltaResponse([]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    await syncable.sync(ctx, "");

    expect(capturedUrls.some((u) => u.includes("/me/mailFolders/inbox/messages/delta?$top="))).toBe(
      true,
    );
  });

  // ── L95: valid cursor with a nextUrl → uses that URL as the page URL ─────
  test("valid cursor uses stored nextUrl for continuation", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });
    const nextUrl =
      "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=continuation123";
    const cursor = encodeOutlookSyncCursor({ v: 2, mail: { nextUrl } });

    const capturedUrls: string[] = [];
    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      capturedUrls.push(url);
      return deltaResponse([]);
    }) as typeof fetch);

    await syncable.sync(ctx, cursor);

    expect(capturedUrls.some((u) => u.includes("continuation123"))).toBe(true);
  });

  // ── L95: cursor with invalid prefix → dec undefined → nextUrl falls to null
  test("cursor with wrong prefix is ignored, falls back to initial URL", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });
    // Wrong prefix — decodeOutlookSyncCursor returns undefined
    const badCursor = "nimbus-OTHER:abc123";

    const capturedUrls: string[] = [];
    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      capturedUrls.push(url);
      if (url.includes("/messages/delta")) {
        return deltaResponse([]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    await syncable.sync(ctx, badCursor);

    // Should fall back to the initial ?$top= URL, not the bad cursor
    expect(capturedUrls.some((u) => u.includes("/me/mailFolders/inbox/messages/delta?$top="))).toBe(
      true,
    );
  });

  // ── L106: empty value array → 0 upserted ─────────────────────────────────
  test("returns 0 upserted when value array is empty", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([]); // empty value
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    const r = await syncable.sync(ctx, null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.itemsDeleted).toBe(0);
  });

  // ── L106: response without value key → 0 upserted ────────────────────────
  test("returns 0 upserted when value key is absent from response", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        // No value key at all
        return new Response(
          JSON.stringify({
            "@odata.deltaLink":
              "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?token=end",
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    const r = await syncable.sync(ctx, null);
    expect(r.itemsUpserted).toBe(0);
  });

  // ── L112/L114: removed message with valid id → deleted, not upserted ─────
  test("deletes message marked with @removed", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    // First upsert the message so it exists in the db
    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([{ id: "todelete", subject: "Will be deleted" }]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    const r1 = await syncable.sync(ctx, null);
    expect(r1.itemsUpserted).toBe(1);

    // Now send the same id as removed
    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([{ id: "todelete", "@removed": { reason: "deleted" } }]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    const r2 = await syncable.sync(ctx, null);
    expect(r2.itemsDeleted).toBe(1);
    expect(r2.itemsUpserted).toBe(0);

    const row = db
      .query("SELECT id FROM item WHERE id = ?")
      .get(itemPrimaryKey("outlook", "todelete")) as { id: string } | null;
    expect(row).toBeNull();
  });

  // ── L114: @removed entry with undefined id → delete branch NOT taken ────────
  // removed=true but id=undefined: the `if (removed && id !== undefined && id !== "")`
  // guard is false, so deleteItemByServiceExternal is NOT called (itemsDeleted stays 0).
  test("@removed entry with undefined id does not trigger delete", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return deltaResponse([
          { "@removed": { reason: "deleted" } }, // no id: remove-guard fails, no delete
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    const r = await syncable.sync(ctx, null);
    // No delete should have fired
    expect(r.itemsDeleted).toBe(0);
    // No rows should be in the DB (upsertMessage returns early for undefined id)
    const allRows = db.query("SELECT id FROM item").all() as { id: string }[];
    expect(allRows).toHaveLength(0);
  });

  // ── pagination: nextLink present → hasMore = true, cursor stored ──────────
  test("returns hasMore=true and stores nextLink cursor when nextLink present", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });
    const nextLink =
      "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=page2";

    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/messages/delta")) {
        return new Response(
          JSON.stringify({
            value: [{ id: "pg1msg", subject: "Page 1" }],
            "@odata.nextLink": nextLink,
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    const r = await syncable.sync(ctx, null);
    expect(r.hasMore).toBe(true);
    expect(r.itemsUpserted).toBe(1);

    const dec = decodeOutlookSyncCursor(r.cursor ?? "");
    expect(dec?.mail.nextUrl).toBe(nextLink);
  });

  // ── cursor with null nextUrl → dec.nextUrl is null → fallback to initial ─
  test("cursor with null nextUrl falls back to initial URL", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });
    const cursor = encodeOutlookSyncCursor({ v: 2, mail: { nextUrl: null } });

    const capturedUrls: string[] = [];
    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      capturedUrls.push(url);
      return deltaResponse([]);
    }) as typeof fetch);

    await syncable.sync(ctx, cursor);

    // null nextUrl means no continuation, should use the default initial URL
    expect(capturedUrls.some((u) => u.includes("/me/mailFolders/inbox/messages/delta?$top="))).toBe(
      true,
    );
  });

  test("a pre-upgrade outl1 cursor is ignored and the initial delta URL is used", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });
    // Built with the OLD "nimbus-outl1:" prefix — must decode to undefined
    // under the bumped "nimbus-outl2:" CURSOR_PREFIX and fall through to the
    // initial (i.e. $select-bearing) request URL.
    const oldPrefixCursor = `nimbus-outl1:${Buffer.from(
      JSON.stringify({
        v: 1,
        nextUrl: "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?x=1",
      }),
    ).toString("base64url")}`;

    let seenUrl = "";
    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      const url = requestUrlString(input);
      seenUrl = url;
      if (url.includes("/messages/delta")) {
        return deltaResponse([]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch);

    await syncable.sync(ctx, oldPrefixCursor);

    expect(seenUrl).toContain("/me/mailFolders/inbox/messages/delta");
    expect(decodeURIComponent(seenUrl)).toContain("body");
  });

  test("a pre-upgrade outl2 cursor is ignored and the initial $select carries isRead", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });
    // A stored delta link keeps the projection that minted it, so an outl2 link would never
    // return `isRead`: the prefix bump makes the mailbox re-list once through the initial URL.
    const outl2Cursor = `nimbus-outl2:${Buffer.from(
      JSON.stringify({
        v: 1,
        nextUrl: "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?x=1",
      }),
    ).toString("base64url")}`;
    expect(decodeOutlookSyncCursor(outl2Cursor)).toBeUndefined();

    let seenUrl = "";
    globalThis.fetch = withEmptyCalendar((async (input: FetchInput) => {
      seenUrl = requestUrlString(input);
      return deltaResponse([]);
    }) as typeof fetch);

    await syncable.sync(ctx, outl2Cursor);

    expect(new URL(seenUrl).searchParams.get("$select")).toBe(
      "id,subject,bodyPreview,body,receivedDateTime,lastModifiedDateTime,webLink,from,isRead",
    );
  });

  describe("read state", () => {
    const metaOf = (db: import("bun:sqlite").Database, id: string): Record<string, unknown> => {
      const row = db
        .query("SELECT metadata FROM item WHERE id = ?")
        .get(itemPrimaryKey("outlook", id)) as { metadata: string };
      return JSON.parse(row.metadata) as Record<string, unknown>;
    };
    const msg = (id: string, extra: Record<string, unknown>) => ({
      id,
      subject: id,
      bodyPreview: "p",
      receivedDateTime: "2026-11-01T08:00:00Z",
      lastModifiedDateTime: "2026-11-01T08:00:00Z",
      ...extra,
    });

    test("isRead true and false index is_read with meta_v; a missing or non-boolean isRead writes neither", async () => {
      const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
      const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });
      globalThis.fetch = withEmptyCalendar((async () =>
        deltaResponse([
          msg("r", { isRead: true }),
          msg("u", { isRead: false }),
          msg("none", {}),
          msg("odd", { isRead: "yes" }),
        ])) as unknown as typeof fetch);
      await syncable.sync(ctx, null);
      expect(metaOf(db, "r")).toMatchObject({ is_read: true, meta_v: 1 });
      expect(metaOf(db, "u")).toMatchObject({ is_read: false, meta_v: 1 });
      for (const id of ["none", "odd"]) {
        const m = metaOf(db, id);
        expect("is_read" in m).toBe(false);
        expect("meta_v" in m).toBe(false);
      }
    });

    test("a later delta page that re-reports a message with isRead flipped updates the row", async () => {
      const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
      const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });
      globalThis.fetch = withEmptyCalendar((async () =>
        deltaResponse([msg("m", { isRead: false })])) as unknown as typeof fetch);
      await syncable.sync(ctx, null);
      expect(metaOf(db, "m")["is_read"]).toBe(false);
      globalThis.fetch = withEmptyCalendar((async () =>
        deltaResponse([msg("m", { isRead: true })])) as unknown as typeof fetch);
      await syncable.sync(ctx, null);
      expect(metaOf(db, "m")["is_read"]).toBe(true);
    });
  });
});
