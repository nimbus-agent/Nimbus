import { expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  describeWithFetchRestore,
  expectServiceItemCount,
  syncTestContext,
  urlFromFetchInput,
} from "./connector-sync-test-helpers.ts";
import { makeRecording, makeZoomVault } from "./testing/zoom-sync.test-helpers.ts";
import { createZoomSyncable } from "./zoom-sync.ts";

describeWithFetchRestore("zoom-sync", () => {
  test("Walk B transcript download network error is skipped (catch branch)", async () => {
    // fetch throws a network error → catch block → kind === "skip"
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(
          JSON.stringify({
            meetings: [makeRecording({ meetingId: 910, uuid: "uuid-910", fileId: "tx-net" })],
            next_page_token: "",
          }),
          { status: 200 },
        );
      }
      // Transcript download → network error
      throw new TypeError("network failure");
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    // The cycle should complete (error was swallowed), transcript was not upserted
    expect(r.cursor).not.toBeNull();
    const txCount = db
      .prepare("SELECT COUNT(*) AS c FROM item WHERE service = 'zoom' AND type = 'transcript'")
      .get() as { c: number };
    expect(txCount.c).toBe(0);
    // The parent meeting was still upserted
    const meetingCount = db
      .prepare("SELECT COUNT(*) AS c FROM item WHERE service = 'zoom' AND type = 'meeting'")
      .get() as { c: number };
    expect(meetingCount.c).toBe(1);
  });

  test("Walk B transcript: non-ok, non-429 HTTP response → kind done, upserted 0", async () => {
    // res.ok is false but status !== 429 → line 248 branch
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(
          JSON.stringify({
            meetings: [makeRecording({ meetingId: 920, uuid: "uuid-920", fileId: "tx-403" })],
            next_page_token: "",
          }),
          { status: 200 },
        );
      }
      // Transcript download → 403 Forbidden
      return new Response("Forbidden", { status: 403 });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    // Cycle completed, no transcript upserted, meeting was upserted
    expect(r.cursor).not.toBeNull();
    const txCount = db
      .prepare("SELECT COUNT(*) AS c FROM item WHERE service = 'zoom' AND type = 'transcript'")
      .get() as { c: number };
    expect(txCount.c).toBe(0);
    expectServiceItemCount(db, "zoom", 1); // just the meeting
  });

  test("Walk B transcript: empty VTT body → mapZoomTranscriptToItem returns null (row null branch)", async () => {
    // vttToPlainText("") returns "" → plainText.trim() === "" → mapZoomTranscriptToItem returns null
    // → line 257 branch: kind done, upserted 0
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(
          JSON.stringify({
            meetings: [makeRecording({ meetingId: 930, uuid: "uuid-930", fileId: "tx-empty" })],
            next_page_token: "",
          }),
          { status: 200 },
        );
      }
      // Empty VTT body — plaintext will be empty string
      return new Response("", { status: 200, headers: { "Content-Type": "text/vtt" } });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    // No transcript row (empty body → mapper returned null)
    const txCount = db
      .prepare("SELECT COUNT(*) AS c FROM item WHERE service = 'zoom' AND type = 'transcript'")
      .get() as { c: number };
    expect(txCount.c).toBe(0);
    // Parent meeting still upserted
    expectServiceItemCount(db, "zoom", 1);
  });

  test("Walk B processTranscriptsForMeeting: recording_files not an array is a no-op", async () => {
    // meeting["recording_files"] is not an array → early return (line 272)
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(
          JSON.stringify({
            meetings: [
              {
                id: 940,
                uuid: "uuid-940",
                topic: "No files field",
                host_id: "host-1",
                start_time: "2026-06-01T10:00:00Z",
                // recording_files is a string, not an array
                recording_files: "not-an-array",
              },
            ],
            next_page_token: "",
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    // No transcript rows; parent meeting was upserted
    const txCount = db
      .prepare("SELECT COUNT(*) AS c FROM item WHERE service = 'zoom' AND type = 'transcript'")
      .get() as { c: number };
    expect(txCount.c).toBe(0);
    expectServiceItemCount(db, "zoom", 1);
  });

  test("Walk B processTranscriptsForMeeting: missing uuid is a no-op for transcripts", async () => {
    // meetingUuid === undefined || meetingUuid === "" → early return (line 276)
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(
          JSON.stringify({
            meetings: [
              {
                id: 950,
                // uuid is absent entirely
                topic: "No UUID meeting",
                host_id: "host-1",
                start_time: "2026-06-01T10:00:00Z",
                recording_files: [
                  {
                    id: "tx-nouuid",
                    file_type: "TRANSCRIPT",
                    download_url: "https://api.zoom.us/v2/transcript-download/tx-nouuid.vtt",
                  },
                ],
              },
            ],
            next_page_token: "",
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    // No transcripts; meeting was upserted (meeting has id=950)
    const txCount = db
      .prepare("SELECT COUNT(*) AS c FROM item WHERE service = 'zoom' AND type = 'transcript'")
      .get() as { c: number };
    expect(txCount.c).toBe(0);
    expectServiceItemCount(db, "zoom", 1);
  });

  test("Walk B selectTranscriptFile: file with empty-string id is skipped", async () => {
    // fileId === "" → selectTranscriptFile returns null → skip
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(
          JSON.stringify({
            meetings: [
              {
                id: 960,
                uuid: "uuid-960",
                topic: "Empty file id",
                host_id: "host-1",
                start_time: "2026-06-01T10:00:00Z",
                recording_files: [
                  {
                    id: "", // empty string id
                    file_type: "TRANSCRIPT",
                    download_url: "https://api.zoom.us/v2/transcript-download/empty.vtt",
                  },
                ],
              },
            ],
            next_page_token: "",
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    const txCount = db
      .prepare("SELECT COUNT(*) AS c FROM item WHERE service = 'zoom' AND type = 'transcript'")
      .get() as { c: number };
    expect(txCount.c).toBe(0);
  });

  test("Walk B selectTranscriptFile: file with missing download_url is skipped", async () => {
    // downloadUrl === undefined || downloadUrl === "" → selectTranscriptFile returns null
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(
          JSON.stringify({
            meetings: [
              {
                id: 970,
                uuid: "uuid-970",
                topic: "No download URL",
                host_id: "host-1",
                start_time: "2026-06-01T10:00:00Z",
                recording_files: [
                  {
                    id: "tx-nodl",
                    file_type: "TRANSCRIPT",
                    // download_url is absent
                  },
                ],
              },
            ],
            next_page_token: "",
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    const txCount = db
      .prepare("SELECT COUNT(*) AS c FROM item WHERE service = 'zoom' AND type = 'transcript'")
      .get() as { c: number };
    expect(txCount.c).toBe(0);
  });
});
