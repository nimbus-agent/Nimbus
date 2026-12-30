import { afterEach, describe, expect, test } from "bun:test";
import { itemPrimaryKey } from "../index/item-store.ts";
import {
  createOAuthConnectorTestSetup,
  registerGlobalFetchRestore,
  requestUrlString,
} from "../testing/bun-test-support.ts";
import { createGmailSyncable, decodeGmailSyncCursor, encodeGmailSyncCursor } from "./gmail-sync.ts";
import { capturingLogger, type FetchInput } from "./testing/gmail-sync.test-helpers.ts";

describe("createGmailSyncable", () => {
  registerGlobalFetchRestore(afterEach);

  test("list phase: messages.get 404 is skipped, sync continues, warn logged", async () => {
    const setup = await createOAuthConnectorTestSetup("google", "gmail");
    const { logger, warns } = capturingLogger(setup.ctx.logger);
    const ctx = { ...setup.ctx, logger };
    const syncable = createGmailSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/messages?")) {
        return new Response(
          JSON.stringify({
            messages: [
              { id: "ok1", threadId: "t1" },
              { id: "gone", threadId: "t2" },
              { id: "ok2", threadId: "t3" },
            ],
            nextPageToken: "",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/gmail/v1/users/me/messages/gone")) {
        return new Response(
          JSON.stringify({
            error: { code: 404, message: "Requested entity was not found." },
          }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      }
      const okMatch = /\/gmail\/v1\/users\/me\/messages\/(ok\d)/.exec(url);
      if (okMatch !== null) {
        const id = okMatch[1];
        return new Response(
          JSON.stringify({
            id,
            threadId: `thread-${id}`,
            snippet: "snip",
            internalDate: "1700000000000",
            labelIds: ["INBOX"],
            payload: {
              headers: [
                { name: "Subject", value: `Subject ${id}` },
                { name: "From", value: "a@b.com" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/gmail/v1/users/me/profile")) {
        return new Response(JSON.stringify({ historyId: "777" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await syncable.sync(ctx, null);
    expect(result.itemsUpserted).toBe(2);
    expect(result.hasMore).toBe(true);

    const skipWarn = warns.find((w) => {
      const o = w.obj as Record<string, unknown> | null;
      return (
        o !== null && o["service"] === "gmail" && o["messageId"] === "gone" && o["stage"] === "list"
      );
    });
    expect(skipWarn).toBeDefined();
  });

  test("list phase: message with undefined id is skipped", async () => {
    // Covers L67 TRUE branch: mid === undefined → continue
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const syncable = createGmailSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/messages?")) {
        return new Response(
          JSON.stringify({
            // entry with no id and one with empty id
            messages: [{ threadId: "t1" }, { id: "", threadId: "t2" }],
            nextPageToken: "",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/gmail/v1/users/me/profile")) {
        return new Response(JSON.stringify({ historyId: "501" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await syncable.sync(ctx, null);
    // Both entries skipped (no id / empty id)
    expect(result.itemsUpserted).toBe(0);
    expect(result.hasMore).toBe(true);
  });

  test("list phase: meta.id missing is filled from list entry id; threadId fallback applied", async () => {
    // Covers L82 (meta.id ?? mid fallback) and L83-L84 (threadId fallback when meta.threadId empty)
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const syncable = createGmailSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/messages?")) {
        return new Response(
          JSON.stringify({
            messages: [{ id: "mX", threadId: "thX" }],
            nextPageToken: "",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/gmail/v1/users/me/messages/mX")) {
        // Return a resource WITHOUT id and WITHOUT threadId so both fallbacks fire
        return new Response(
          JSON.stringify({
            // id intentionally omitted → meta.id will be undefined → fallback to "mX"
            // threadId intentionally omitted → fallback to e.threadId "thX"
            snippet: "meta-fallback",
            internalDate: "1700000000000",
            labelIds: ["INBOX"],
            payload: {
              headers: [
                { name: "Subject", value: "Fallback Test" },
                { name: "From", value: "x@y.com" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/gmail/v1/users/me/profile")) {
        return new Response(JSON.stringify({ historyId: "502" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await syncable.sync(ctx, null);
    expect(result.itemsUpserted).toBe(1);
    // Verify the item was upserted using the filled-in id "mX"
    const row = db
      .query("SELECT title FROM item WHERE id = ?")
      .get(itemPrimaryKey("gmail", "mX")) as { title: string } | null;
    expect(row?.title).toBe("Fallback Test");
  });

  test("list phase: nextPageToken present → hasMore=true with list-phase cursor", async () => {
    // Covers L94 TRUE branch: next token triggers hasMore=true
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const syncable = createGmailSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/messages?")) {
        return new Response(
          JSON.stringify({
            messages: [],
            nextPageToken: "page2token",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/users/me/profile")) return Response.json({ historyId: "9" });
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await syncable.sync(ctx, null);
    expect(result.hasMore).toBe(true);
    const dec = decodeGmailSyncCursor(result.cursor ?? "");
    expect(dec?.phase).toBe("list");
    if (dec?.phase === "list") {
      expect(dec.pageToken).toBe("page2token");
    }
  });

  test("list phase: profile returns empty historyId → throws", async () => {
    // Covers L106 TRUE branch: historyId missing → throws Error
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const syncable = createGmailSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/messages?")) {
        return new Response(JSON.stringify({ nextPageToken: "" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/gmail/v1/users/me/profile")) {
        // historyId missing entirely
        return new Response(JSON.stringify({ emailAddress: "test@example.com" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    await expect(syncable.sync(ctx, null)).rejects.toThrow(
      "Gmail sync failed: profile missing historyId",
    );
  });

  test("list-phase cursor with pageToken resumes from that pageToken", async () => {
    // Covers L139 TRUE branch (decoded.phase === "list") and L140 (pageToken passed)
    // Also covers L58 TRUE branch (pageToken is set → searchParams.set called)
    const { ctx } = await createOAuthConnectorTestSetup("google", "gmail");
    const syncable = createGmailSyncable({ ensureGoogleMcpRunning: async () => {} });
    let capturedListUrl = "";

    const cursor = encodeGmailSyncCursor({
      v: 2,
      phase: "list",
      q: "newer_than:30d",
      pageToken: "resumeToken",
      startHistoryId: "9",
    });

    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      if (url.includes("/gmail/v1/users/me/messages?")) {
        capturedListUrl = url;
        return new Response(JSON.stringify({ messages: [], nextPageToken: "" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/gmail/v1/users/me/profile")) {
        return new Response(JSON.stringify({ historyId: "504" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await syncable.sync(ctx, cursor);
    expect(result.hasMore).toBe(true);
    // Verify the pageToken was forwarded in the messages list URL
    expect(capturedListUrl).toContain("pageToken=resumeToken");
    const dec = decodeGmailSyncCursor(result.cursor ?? "");
    expect(dec).toMatchObject({ phase: "clean", label: "SPAM" });
  });
});
