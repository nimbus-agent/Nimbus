import { afterEach, describe, expect, test } from "bun:test";
import { itemPrimaryKey } from "../index/item-store.ts";
import {
  createOAuthConnectorTestSetup,
  expectPrefixedCursorCodecRoundTrip,
  registerGlobalFetchRestore,
  requestUrlString,
} from "../testing/bun-test-support.ts";
import {
  createGmailSyncable,
  decodeGmailSyncCursor,
  encodeGmailSyncCursor,
  type GmailSyncCursor,
} from "./gmail-sync.ts";
import { capturingLogger, type FetchInput } from "./testing/gmail-sync.test-helpers.ts";

describe("Gmail sync cursor codec", () => {
  test("round-trip", () => {
    const samples: GmailSyncCursor[] = [
      { v: 2, phase: "list", q: "newer_than:30d", startHistoryId: "9", pageToken: "pt2" },
      { v: 2, phase: "list", q: "newer_than:30d", startHistoryId: "9", pageToken: null },
      { v: 2, phase: "delta", startHistoryId: "100", pageToken: "hp1" },
      { v: 2, phase: "delta", startHistoryId: "100", pageToken: null },
    ];
    expectPrefixedCursorCodecRoundTrip(
      samples,
      encodeGmailSyncCursor,
      decodeGmailSyncCursor,
      "nimbus-gml2:",
    );
  });

  test("rejects invalid prefixed payload", () => {
    expect(decodeGmailSyncCursor("nimbus-gml2:not-base64!!!")).toBeUndefined();
  });
});

describe("createGmailSyncable", () => {
  registerGlobalFetchRestore(afterEach);

  test("null cursor: messages.list page, then the clean phase, with the profile historyId", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const syncable = createGmailSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/messages?")) {
        return new Response(
          JSON.stringify({
            messages: [{ id: "m1", threadId: "th1" }],
            nextPageToken: "",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/gmail/v1/users/me/messages/m1")) {
        return new Response(
          JSON.stringify({
            id: "m1",
            threadId: "th1",
            snippet: "hello",
            internalDate: "1700000000000",
            labelIds: ["INBOX"],
            payload: {
              headers: [
                { name: "Subject", value: "Hi" },
                { name: "From", value: "a@b.com" },
                { name: "To", value: "c@d.com" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/gmail/v1/users/me/profile")) {
        return new Response(JSON.stringify({ historyId: "999" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await syncable.sync(ctx, null);
    expect(result.hasMore).toBe(true);
    expect(result.itemsUpserted).toBe(1);
    const dec = decodeGmailSyncCursor(result.cursor ?? "");
    expect(dec).toMatchObject({ phase: "clean", label: "SPAM" });
    if (dec?.phase === "clean") {
      expect(dec.startHistoryId).toBe("999");
    }

    const row = db
      .query("SELECT title, service, author_id FROM item WHERE id = ?")
      .get(itemPrimaryKey("gmail", "m1")) as {
      title: string;
      service: string;
      author_id: string | null;
    } | null;
    expect(row?.service).toBe("gmail");
    expect(row?.title).toBe("Hi");
    expect(row?.author_id).not.toBeNull();
  });

  test("delta phase: messages.get 404 in messagesAdded is skipped, sync continues", async () => {
    const setup = await createOAuthConnectorTestSetup("google", "gmail");
    const { logger, warns } = capturingLogger(setup.ctx.logger);
    const ctx = { ...setup.ctx, logger };
    const syncable = createGmailSyncable({ ensureGoogleMcpRunning: async () => {} });
    const cursor = encodeGmailSyncCursor({
      v: 2,
      phase: "delta",
      startHistoryId: "100",
      pageToken: null,
    });

    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/history")) {
        return new Response(
          JSON.stringify({
            history: [
              {
                id: "101",
                messagesAdded: [
                  { message: { id: "ok-a", threadId: "ta" } },
                  { message: { id: "gone-d", threadId: "td" } },
                  { message: { id: "ok-b", threadId: "tb" } },
                ],
              },
            ],
            historyId: "101",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/gmail/v1/users/me/messages/gone-d")) {
        return new Response(
          JSON.stringify({
            error: { code: 404, message: "Requested entity was not found." },
          }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      }
      const okMatch = /\/gmail\/v1\/users\/me\/messages\/(ok-[ab])/.exec(url);
      if (okMatch !== null) {
        const id = okMatch[1];
        return new Response(
          JSON.stringify({
            id,
            threadId: `thread-${id}`,
            snippet: "snip",
            internalDate: "1700000000000",
            labelIds: ["INBOX"],
            payload: { headers: [{ name: "Subject", value: `S ${id}` }] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await syncable.sync(ctx, cursor);
    expect(result.itemsUpserted).toBe(2);

    const skipWarn = warns.find((w) => {
      const o = w.obj as Record<string, unknown> | null;
      return (
        o !== null &&
        o["service"] === "gmail" &&
        o["messageId"] === "gone-d" &&
        o["stage"] === "delta"
      );
    });
    expect(skipWarn).toBeDefined();
  });

  // ── New tests for uncovered branches ────────────────────────────────────────

  test("null cursor: empty messages list goes on to the clean phase with 0 upserts", async () => {
    // Covers L64 fallback: data.messages is undefined → entries = []
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const syncable = createGmailSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/messages?")) {
        // no "messages" key → parseMessagesList returns {} → entries = []
        return new Response(JSON.stringify({ nextPageToken: "" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/gmail/v1/users/me/profile")) {
        return new Response(JSON.stringify({ historyId: "500" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await syncable.sync(ctx, null);
    expect(result.itemsUpserted).toBe(0);
    expect(result.hasMore).toBe(true);
    const dec = decodeGmailSyncCursor(result.cursor ?? "");
    expect(dec).toMatchObject({ phase: "clean", label: "SPAM" });
  });

  test("non-prefix cursor → reset to initial list sync", async () => {
    // Covers L129 TRUE branch: cursor doesn't start with GMAIL_CURSOR_PREFIX
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const syncable = createGmailSyncable({ ensureGoogleMcpRunning: async () => {} });
    let listCalled = false;

    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/messages?")) {
        listCalled = true;
        return new Response(JSON.stringify({ nextPageToken: "" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/gmail/v1/users/me/profile")) {
        return new Response(JSON.stringify({ historyId: "503" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await syncable.sync(ctx, "some-other-prefix:xyz");
    expect(listCalled).toBe(true);
    expect(result.hasMore).toBe(true);
    const dec = decodeGmailSyncCursor(result.cursor ?? "");
    expect(dec).toMatchObject({ phase: "clean", label: "SPAM" });
  });

  test("corrupt cursor (valid prefix, invalid payload) → throws", async () => {
    // Covers L135 TRUE branch: decodeGmailSyncCursor returns undefined → throw
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const syncable = createGmailSyncable({ ensureGoogleMcpRunning: async () => {} });

    // Build a string with the right prefix but garbage base64 body
    const badCursor = "nimbus-gml2:!!!notbase64!!!";

    globalThis.fetch = (async (_input: FetchInput) => {
      return new Response("should not be called", { status: 500 });
    }) as typeof fetch;

    await expect(syncable.sync(ctx, badCursor)).rejects.toThrow("Gmail sync: corrupt cursor");
  });

  test("delta phase: history 404 (reset) → falls back to initial list sync", async () => {
    // Covers L144 TRUE branch: fetched.kind === "reset"
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const syncable = createGmailSyncable({ ensureGoogleMcpRunning: async () => {} });
    let listCalled = false;

    const cursor = encodeGmailSyncCursor({
      v: 2,
      phase: "delta",
      startHistoryId: "200",
      pageToken: null,
    });

    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/history")) {
        // Return 404 → fetchGmailHistoryOrReset will return { kind: "reset" }
        return new Response(
          JSON.stringify({ error: { code: 404, message: "History not found" } }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/gmail/v1/users/me/messages?")) {
        listCalled = true;
        return new Response(JSON.stringify({ nextPageToken: "" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/gmail/v1/users/me/profile")) {
        return new Response(JSON.stringify({ historyId: "505" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await syncable.sync(ctx, cursor);
    expect(listCalled).toBe(true);
    expect(result.hasMore).toBe(true);
    const dec = decodeGmailSyncCursor(result.cursor ?? "");
    expect(dec).toMatchObject({ phase: "clean", label: "SPAM" });
    if (dec?.phase === "clean") {
      expect(dec.startHistoryId).toBe("505");
    }
  });

  test("delta phase: nextPageToken in history response → hasMore=true with delta cursor", async () => {
    // Covers L155 TRUE branch: nextPage present → returns hasMore=true delta cursor
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const syncable = createGmailSyncable({ ensureGoogleMcpRunning: async () => {} });

    const cursor = encodeGmailSyncCursor({
      v: 2,
      phase: "delta",
      startHistoryId: "300",
      pageToken: null,
    });

    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/history")) {
        return new Response(
          JSON.stringify({
            history: [],
            historyId: "301",
            nextPageToken: "deltaPage2",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await syncable.sync(ctx, cursor);
    expect(result.hasMore).toBe(true);
    const dec = decodeGmailSyncCursor(result.cursor ?? "");
    expect(dec?.phase).toBe("delta");
    if (dec?.phase === "delta") {
      expect(dec.pageToken).toBe("deltaPage2");
      expect(dec.startHistoryId).toBe("300");
    }
  });
});
