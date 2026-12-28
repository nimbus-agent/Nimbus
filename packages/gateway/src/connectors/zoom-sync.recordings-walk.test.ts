import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  describeWithFetchRestore,
  expectServiceItemCount,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import {
  CURSOR_PREFIX,
  makeRecording,
  makeZoomVault,
  stubAllZoomUrls,
  VTT_SAMPLE,
} from "./testing/zoom-sync.test-helpers.ts";
import { createZoomSyncable } from "./zoom-sync.ts";

describeWithFetchRestore("zoom-sync", () => {
  test("Walk B — successful cycle advances lastRecordingsTo in the cursor", async () => {
    stubAllZoomUrls({
      recordingsMeetings: [makeRecording({ meetingId: 700, uuid: "uuid-700" })],
    });
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    expect(r.cursor).not.toBeNull();
    const decoded = JSON.parse(
      Buffer.from((r.cursor as string).slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    ) as { lastRecordingsTo: string | null; pass: number };
    expect(decoded.pass).toBe(1);
    expect(decoded.lastRecordingsTo).not.toBeNull();
    // Within ~10 seconds of now (the walk's `to`).
    const lastToMs = Date.parse(decoded.lastRecordingsTo as string);
    expect(Math.abs(Date.now() - lastToMs)).toBeLessThan(10_000);
  });

  test("Walk B — incremental sync uses lastRecordingsTo as `from`", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      urls.push(url);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      return new Response(VTT_SAMPLE, { status: 200 });
    }) as typeof fetch;

    const priorTo = new Date(Date.now() - 5 * 86_400_000).toISOString(); // 5 days ago
    const priorCursor = `${CURSOR_PREFIX}${Buffer.from(
      JSON.stringify({ pass: 1, lastRecordingsTo: priorTo }),
    ).toString("base64url")}`;
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), priorCursor);

    const recordingsUrl = urls.find((u) => u.includes("/v2/users/me/recordings"));
    expect(recordingsUrl).toBeDefined();
    // The `from` param must be the prior `to`.
    expect(recordingsUrl?.includes(`from=${encodeURIComponent(priorTo)}`)).toBe(true);
  });

  test("nextRecordingsWindow returns null when lastRecordingsTo is in the future", async () => {
    // lastToMs >= nowMs → window === null → Walk B is skipped
    const futureDate = new Date(Date.now() + 2 * 86_400_000).toISOString(); // 2 days in the future
    const payload = Buffer.from(JSON.stringify({ pass: 1, lastRecordingsTo: futureDate })).toString(
      "base64url",
    );
    const futCursor = `${CURSOR_PREFIX}${payload}`;

    const urls: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      urls.push(url);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), futCursor);

    // No recordings URL should have been fetched — Walk B was skipped
    expect(urls.some((u) => u.includes("/v2/users/me/recordings"))).toBe(false);
    // Should still return a valid cursor
    expect(r.cursor).not.toBeNull();
  });

  test("nextRecordingsWindow returns null when lastRecordingsTo is unparseable", async () => {
    // !Number.isFinite(Date.parse(lastTo)) → return null → Walk B skipped
    const payload = Buffer.from(
      JSON.stringify({ pass: 1, lastRecordingsTo: "not-a-date" }),
    ).toString("base64url");
    const badDateCursor = `${CURSOR_PREFIX}${payload}`;

    const urls: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      urls.push(url);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), badDateCursor);

    // Walk B must have been skipped (no recordings URL hit)
    expect(urls.some((u) => u.includes("/v2/users/me/recordings"))).toBe(false);
    expect(r.cursor).not.toBeNull();
  });

  test("Walk B — recordings HTTP error stops walk without advancing cursor", async () => {
    // runRecordingsWalk: outcome.kind !== "ok" on first page → return out (line 388)
    stubAllZoomUrls({ meetings: [], recordingsStatus: 500 });
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    // Walk completed without error but advancedTo stays null → cursor lastRecordingsTo stays null
    expect(r.cursor).not.toBeNull();
    const decoded = JSON.parse(
      Buffer.from((r.cursor as string).slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    ) as { lastRecordingsTo: string | null };
    expect(decoded.lastRecordingsTo).toBeNull();
  });

  test("Walk B — recordings pagination uses next_page_token", async () => {
    // runRecordingsWalk loop: pageResult.stop === false → pageToken = pageResult.nextPageToken
    let recordingsPage = 0;
    const urls: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      urls.push(url);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        recordingsPage += 1;
        if (recordingsPage === 1) {
          return new Response(
            JSON.stringify({
              meetings: [makeRecording({ meetingId: 980, uuid: "uuid-980" })],
              next_page_token: "rec-page-2-token",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        // Page 2: last page
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      // Transcript download
      return new Response(VTT_SAMPLE, { status: 200, headers: { "Content-Type": "text/vtt" } });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    expect(recordingsPage).toBe(2);
    // The second page URL should contain the page token
    const page2Url = urls.find((u) => u.includes("next_page_token=rec-page-2-token"));
    expect(page2Url).toBeDefined();
    // Walk completed cleanly → advancedTo was set
    const decoded = JSON.parse(
      Buffer.from((r.cursor as string).slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    ) as { lastRecordingsTo: string | null };
    expect(decoded.lastRecordingsTo).not.toBeNull();
  });

  test("Walk B processRecordingsPage: non-array meetings field is treated as empty", async () => {
    // meetingsRaw is not an array → meetings = [] (line 353, falsy branch)
    // Results in stop === true (meetings.length === 0)
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(
          JSON.stringify({
            // meetings is an object, not an array
            meetings: { not: "an-array" },
            next_page_token: "",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    // Zero items; walk should have advanced (empty result = clean finish)
    expect(r.itemsUpserted).toBe(0);
    const decoded = JSON.parse(
      Buffer.from((r.cursor as string).slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    ) as { lastRecordingsTo: string | null };
    // Empty page means stop=true, walk "completes" → advancedTo set
    expect(decoded.lastRecordingsTo).not.toBeNull();
  });

  test("Walk B processRecordingsPage: non-record meeting entry is skipped", async () => {
    // asRecord(meetingRaw) === undefined → continue (line 356-358)
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(
          JSON.stringify({
            // One valid meeting + one non-record (null) entry
            meetings: [
              null, // asRecord(null) === undefined → skipped
              makeRecording({ meetingId: 990, uuid: "uuid-990" }),
            ],
            next_page_token: "",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(VTT_SAMPLE, { status: 200, headers: { "Content-Type": "text/vtt" } });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    // The valid meeting (+ transcript) should have been upserted; null entry skipped
    expect(r.itemsUpserted).toBeGreaterThanOrEqual(1);
    expectServiceItemCount(db, "zoom", 2); // meeting + transcript
  });

  test("Walk B runRecordingsWalk: non-object parsed body breaks the walk cleanly", async () => {
    // asRecord(outcome.parsed) === undefined → break, then advancedTo = window.to
    // We achieve this by returning a JSON string as the recordings response body
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        // A JSON number (not an object) — connectorFetch parses fine; asRecord returns undefined
        return new Response(JSON.stringify(42), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    // Walk broke cleanly (no rate-limit) → advancedTo was still set
    expect(r.cursor).not.toBeNull();
    const decoded = JSON.parse(
      Buffer.from((r.cursor as string).slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    ) as { lastRecordingsTo: string | null };
    expect(decoded.lastRecordingsTo).not.toBeNull();
  });

  test("recordingsPath includes next_page_token when pageToken is non-empty", async () => {
    // Indirectly exercises line 81 (recordingsPath pageToken !== "")
    // The recordings pagination test above already hits this;
    // this test verifies the URL shape explicitly.
    // NOTE: processRecordingsPage sets stop=true when meetings.length === 0,
    // so page 1 must have ≥1 meeting to allow the loop to continue to page 2.
    const urls: string[] = [];
    let recordingsPage = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      urls.push(url);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        recordingsPage += 1;
        if (recordingsPage === 1) {
          return new Response(
            JSON.stringify({
              // Non-empty meetings list keeps stop=false so the loop continues
              meetings: [makeRecording({ meetingId: 991, uuid: "uuid-991" })],
              next_page_token: "next-token-abc",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      // Transcript download
      return new Response(VTT_SAMPLE, { status: 200, headers: { "Content-Type": "text/vtt" } });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    // Second recordings URL must contain the next_page_token param
    const page2Url = urls.find(
      (u) => u.includes("/v2/users/me/recordings") && u.includes("next_page_token=next-token-abc"),
    );
    expect(page2Url).toBeDefined();
  });
});
