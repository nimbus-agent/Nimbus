import { expect, test } from "bun:test";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import {
  boundTestCapabilities,
  createMemoryIndexDb,
  createStubVault,
  describeWithFetchRestore,
  EMPTY_NIMBUS_VAULT,
  expectServiceItemCount,
  expectSyncNoopResult,
  silentSyncContextExtras,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { CURSOR_PREFIX, makeZoomVault, stubAllZoomUrls } from "./testing/zoom-sync.test-helpers.ts";
import { createZoomSyncable } from "./zoom-sync.ts";

function makeMeeting(id: number, topic = "Test Meeting", startTime = "2026-06-01T10:00:00Z") {
  return { id, topic, start_time: startTime };
}

function stubMeetingsFetch(
  pages: Array<{ meetings: unknown[]; next_page_token: string; status?: number }>,
): { fetchCount: { n: number } } {
  const fetchCount = { n: 0 };
  let i = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = urlFromFetchInput(input);
    if (url.includes("/v2/users/me/recordings")) {
      // Walk B fires every cycle; these Walk-A-focused tests want it to be a
      // no-op (empty recordings list → no transcript downloads). Not counted
      // in fetchCount.n, which tracks meetings-list pages only.
      return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (!url.includes("/v2/users/me/meetings")) {
      throw new Error(`stubMeetingsFetch: unexpected URL: ${url}`);
    }
    fetchCount.n += 1;
    const page = pages[i];
    i += 1;
    if (page === undefined) {
      throw new Error(`stubMeetingsFetch: call ${fetchCount.n} exceeds ${pages.length} pages`);
    }
    const status = page.status ?? 200;
    if (status !== 200) {
      return new Response("Internal Server Error", { status });
    }
    return new Response(
      JSON.stringify({ meetings: page.meetings, next_page_token: page.next_page_token }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
  return { fetchCount };
}

function withAcquireTracking(ctx: ReturnType<typeof syncTestContext>) {
  const acquireProviders: string[] = [];
  const originalAcquire = ctx.rateLimiter.acquire.bind(ctx.rateLimiter);
  ctx.rateLimiter.acquire = async (provider, tokens?) => {
    acquireProviders.push(provider);
    return originalAcquire(provider, tokens);
  };
  return { ctx, acquireProviders };
}

describeWithFetchRestore("zoom-sync", () => {
  test("noop when zoom.oauth is absent", async () => {
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "zoom"), null);
    expectSyncNoopResult(r);
    expectServiceItemCount(db, "zoom", 0);
  });

  test("upserts a single page of meetings and acquires the rate limiter", async () => {
    const { fetchCount } = stubMeetingsFetch([
      { meetings: [makeMeeting(1, "Alpha", "2026-06-01T10:00:00Z")], next_page_token: "" },
    ]);
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const baseCtx = syncTestContext(db, makeZoomVault(), "zoom");
    const { ctx, acquireProviders } = withAcquireTracking(baseCtx);

    const r = await sync.sync(ctx, null);

    expect(r.itemsUpserted).toBe(1);
    expect(fetchCount.n).toBeGreaterThanOrEqual(1);
    expect(acquireProviders.filter((p) => p === "zoom").length).toBeGreaterThanOrEqual(1);
    expectServiceItemCount(db, "zoom", 1);
  });

  test("follows next_page_token for two pages then stops", async () => {
    const { fetchCount } = stubMeetingsFetch([
      {
        meetings: [makeMeeting(1, "A", "2026-06-01T10:00:00Z")],
        next_page_token: "token2",
      },
      {
        meetings: [makeMeeting(2, "B", "2026-06-02T10:00:00Z")],
        next_page_token: "",
      },
    ]);
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const baseCtx = syncTestContext(db, makeZoomVault(), "zoom");
    const { ctx, acquireProviders } = withAcquireTracking(baseCtx);

    const r = await sync.sync(ctx, null);

    expect(fetchCount.n).toBe(2);
    // 2 meetings-list pages + 1 recordings-list page (Walk B, empty result).
    expect(acquireProviders.filter((p) => p === "zoom")).toHaveLength(3);
    expect(r.itemsUpserted).toBe(2);
    expectServiceItemCount(db, "zoom", 2);
  });

  test("first-page HTTP error returns pass-cursor-empty (cursor unchanged)", async () => {
    stubMeetingsFetch([{ meetings: [], next_page_token: "", status: 500 }]);
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const priorCursor = "nimbus-zoom1:cHJpb3I=";
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), priorCursor);

    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toBe(priorCursor);
    expectServiceItemCount(db, "zoom", 0);
  });

  test("first-page parse error returns pass-cursor-empty (cursor reset to pass1)", async () => {
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (!url.includes("/v2/users/me/meetings")) {
        throw new Error(`unexpected fetch: ${url}`);
      }
      return new Response("not json at all", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });

    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).not.toBeNull();
    expect((r.cursor as string).startsWith(CURSOR_PREFIX)).toBe(true);
    expectServiceItemCount(db, "zoom", 0);
  });

  test("MAX_PAGES caps the walk at 20 fetches", async () => {
    let fetchCount = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/recordings")) {
        // Walk B no-op for this Walk-A pagination cap test.
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (!url.includes("/v2/users/me/meetings")) {
        throw new Error(`unexpected fetch: ${url}`);
      }
      fetchCount += 1;
      const meetingId = fetchCount;
      return new Response(
        JSON.stringify({
          meetings: [makeMeeting(meetingId, `Meeting ${meetingId}`, "2026-06-01T10:00:00Z")],
          next_page_token: "more",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const fastLimiter = new ProviderRateLimiter({
      zoom: { requestsPerMinute: 6000, burstSize: 100 },
    });
    const ctx = {
      db,
      vault: makeZoomVault(),
      ...silentSyncContextExtras(),
      ...boundTestCapabilities(db, makeZoomVault(), "zoom"),
      rateLimiter: fastLimiter,
    };

    const r = await sync.sync(ctx, null);

    expect(fetchCount).toBe(20);
    expect(r.itemsUpserted).toBe(20);
    expectServiceItemCount(db, "zoom", 20);
  });

  // ----- Additional branch coverage -----

  test("noop when getValidZoomAccessToken throws (corrupt token store)", async () => {
    // vault has a zoom.oauth key but with a payload that causes getValidZoomAccessToken
    // to throw (expired token with no refresh token → the token-refresh path throws).
    const vault = createStubVault({
      "zoom.oauth": JSON.stringify({
        accessToken: "",
        refreshToken: "",
        // Far-past expiry so the "needs refresh" path tries to call refresh and fails
        expiresAt: Date.now() - 10 * 60 * 1000,
      }),
    });
    // No HTTP stub — getValidZoomAccessToken will throw when it attempts refresh
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, vault, "zoom"), null);
    expectSyncNoopResult(r);
    expectServiceItemCount(db, "zoom", 0);
  });

  test("noop when zoom.oauth is empty string", async () => {
    // raw === "" branch in the sync function
    const vault = createStubVault({ "zoom.oauth": "" });
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, vault, "zoom"), null);
    expectSyncNoopResult(r);
  });

  test("decodeCursor handles empty string cursor the same as null", async () => {
    // cursor === "" branch: should behave as null (initial sync)
    stubAllZoomUrls({ meetings: [], recordingsMeetings: [] });
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    // Pass empty string — should not throw and should return a valid cursor
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), "");
    expect(r.cursor).not.toBeNull();
    expect((r.cursor as string).startsWith(CURSOR_PREFIX)).toBe(true);
  });

  test("decodeCursor handles a cursor payload that is not a JSON object", async () => {
    // asRecord(parsed) returns undefined → falls back to emptyCursor()
    // A base64url of a JSON array is a valid prefix-decoded payload but not an object
    const arrayPayload = Buffer.from(JSON.stringify([1, 2, 3])).toString("base64url");
    const badCursor = `${CURSOR_PREFIX}${arrayPayload}`;
    stubAllZoomUrls({ meetings: [], recordingsMeetings: [] });
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), badCursor);
    // Should not throw; should return a valid cursor (treated as initial sync)
    expect(r.cursor).not.toBeNull();
    expect((r.cursor as string).startsWith(CURSOR_PREFIX)).toBe(true);
  });

  test("decodeCursor lastRecordingsTo: empty string field treated as null", async () => {
    // lastTo field is an empty string → treated as null → initial sync window
    const urls: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      urls.push(url);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
    }) as typeof fetch;

    const emptyStringToPayload = Buffer.from(
      JSON.stringify({ pass: 1, lastRecordingsTo: "" }),
    ).toString("base64url");
    const cursor = `${CURSOR_PREFIX}${emptyStringToPayload}`;
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), cursor);

    // Since lastRecordingsTo is treated as null, the initial-sync 30-day window
    // is used → recordings URL should have a 'from' param (not a future date).
    const recUrl = urls.find((u) => u.includes("/v2/users/me/recordings"));
    expect(recUrl).toBeDefined();
    expect(recUrl).toContain("from=");
  });

  test("Walk A mid-walk (page >= 2) HTTP error still runs Walk B", async () => {
    // page === 1 OK, page === 2 HTTP 500 → break out of Walk A, Walk B still runs
    let meetingsPage = 0;
    let recordingsCalled = false;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        meetingsPage += 1;
        if (meetingsPage === 1) {
          return new Response(
            JSON.stringify({
              meetings: [makeMeeting(901, "Meeting A", "2026-06-01T10:00:00Z")],
              next_page_token: "page2token",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        // Page 2: HTTP error
        return new Response("Internal Server Error", { status: 500 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        recordingsCalled = true;
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    // Walk A page 1 gave us one meeting
    expect(r.itemsUpserted).toBe(1);
    // Walk B was still invoked
    expect(recordingsCalled).toBe(true);
  });

  test("extractPage handles non-object meetings response body", async () => {
    // connectorFetch returns a non-object parsed value → extractPage root === undefined
    // We achieve this by returning something like `"not-an-object"` as JSON body
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        // Return a JSON string (not an object) — connectorFetch parses it OK but
        // asRecord("string") returns undefined → extractPage returns empty lists
        return new Response(JSON.stringify("not-an-object"), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    // extractPage returned empty → 0 meetings upserted from Walk A, Walk B no-op
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).not.toBeNull();
  });

  test("upsertMeetings skips malformed meeting records (null id)", async () => {
    // mapZoomMeetingToItem returns null when id field is absent → `continue` branch
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(
          JSON.stringify({
            // A meeting without an 'id' field → mapZoomMeetingToItem returns null
            meetings: [{ topic: "No ID meeting", start_time: "2026-06-01T10:00:00Z" }],
            next_page_token: "",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "zoom", 0);
  });
});
