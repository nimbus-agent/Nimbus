import { expect, test } from "bun:test";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import {
  boundTestCapabilities,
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
  // ----- Walk B tests -----

  test("Walk B upserts a zoom:transcript row for each TRANSCRIPT file", async () => {
    stubAllZoomUrls({
      recordingsMeetings: [
        makeRecording({ meetingId: 100, uuid: "uuid-100", topic: "Design Review" }),
      ],
    });
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);
    expect(r.itemsUpserted).toBeGreaterThanOrEqual(2); // meeting + transcript
    expectServiceItemCount(db, "zoom", 2);
    const txRow = db
      .prepare(
        "SELECT id, title, body_preview FROM item WHERE service = 'zoom' AND type = 'transcript'",
      )
      .get() as { id: string; title: string; body_preview: string };
    expect(txRow.id).toBe("zoom:uuid-100:tx-1");
    expect(txRow.title).toBe("Transcript — Design Review");
    expect(txRow.body_preview.startsWith("Welcome to the design review.")).toBe(true);
  });

  test("Walk B parent-meeting dedupe — past recorded meetings get a zoom:meeting row", async () => {
    // Walk A returns nothing (no scheduled meetings); only the recordings walk
    // surfaces this meeting. The parent-meeting upsert path must still create
    // its zoom:meeting row.
    stubAllZoomUrls({
      meetings: [],
      recordingsMeetings: [
        makeRecording({ meetingId: 200, uuid: "uuid-200", topic: "Past Recording" }),
      ],
    });
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);
    const meetingRow = db
      .prepare("SELECT id FROM item WHERE service = 'zoom' AND type = 'meeting'")
      .get() as { id: string };
    expect(meetingRow.id).toBe("zoom:200");
  });

  test("Walk B skip-if-exists — pre-seeded transcript row suppresses the download fetch", async () => {
    const recordingsMeeting = makeRecording({
      meetingId: 300,
      uuid: "uuid-300",
      topic: "Already Indexed",
      fileId: "tx-cached",
    });
    const stub = stubAllZoomUrls({ recordingsMeetings: [recordingsMeeting] });

    const db = createMemoryIndexDb();
    // Pre-seed a zoom:transcript row at the canonical external_id.
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES ('zoom:uuid-300:tx-cached', 'zoom', 'transcript', 'uuid-300:tx-cached',
               'cached', 'cached', 0, 0)`,
    );
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    // No download fetch should have happened — the download_url was never visited.
    const downloadHit = stub.loggedUrls.some((u) => u.includes("transcript-download"));
    expect(downloadHit).toBe(false);
    // The meeting row is still upserted (the dedupe path).
    expectServiceItemCount(db, "zoom", 2); // pre-seeded transcript + new meeting
  });

  test("Walk B — meeting without TRANSCRIPT-typed files emits no zoom:transcript row", async () => {
    stubAllZoomUrls({
      recordingsMeetings: [
        makeRecording({ meetingId: 400, uuid: "uuid-400", hasTranscript: false }),
      ],
    });
    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);
    const txCount = db
      .prepare("SELECT COUNT(*) AS c FROM item WHERE service = 'zoom' AND type = 'transcript'")
      .get() as { c: number };
    expect(txCount.c).toBe(0);
    // The parent meeting is still upserted.
    expectServiceItemCount(db, "zoom", 1);
  });

  test("Walk B — download fetch sends Bearer header, never URL-token", async () => {
    const observed: { headers: Record<string, string>; url: string }[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = urlFromFetchInput(input);
      observed.push({ url, headers: (init?.headers as Record<string, string>) ?? {} });
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(
          JSON.stringify({
            meetings: [makeRecording({ meetingId: 500, uuid: "uuid-500" })],
            next_page_token: "",
          }),
          { status: 200 },
        );
      }
      return new Response(VTT_SAMPLE, { status: 200 });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    await sync.sync(syncTestContext(db, makeZoomVault("test-access-token"), "zoom"), null);

    const downloadCall = observed.find((o) => o.url.includes("transcript-download"));
    expect(downloadCall).toBeDefined();
    expect(downloadCall?.headers["Authorization"]).toBe("Bearer test-access-token");
    // The URL must NEVER carry the token as a query param.
    expect(downloadCall?.url.includes("access_token=")).toBe(false);
    expect(downloadCall?.url.includes("test-access-token")).toBe(false);
  });

  test("Walk B — 429 mid-walk graceful-breaks without advancing lastRecordingsTo", async () => {
    let downloadCallCount = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(
          JSON.stringify({
            meetings: [makeRecording({ meetingId: 600, uuid: "uuid-600", fileId: "tx-rate" })],
            next_page_token: "",
          }),
          { status: 200 },
        );
      }
      downloadCallCount += 1;
      return new Response("rate limited", { status: 429 });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    const r = await sync.sync(syncTestContext(db, makeZoomVault(), "zoom"), null);

    expect(downloadCallCount).toBe(1); // one 429 → break
    // The transcript was NOT upserted.
    const txCount = db
      .prepare("SELECT COUNT(*) AS c FROM item WHERE service = 'zoom' AND type = 'transcript'")
      .get() as { c: number };
    expect(txCount.c).toBe(0);
    // The cursor was returned (no throw).
    expect(r.cursor).not.toBeNull();
    // The cursor's lastRecordingsTo MUST be null (we did not advance).
    const decoded = JSON.parse(
      Buffer.from((r.cursor as string).slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    ) as { lastRecordingsTo: string | null };
    expect(decoded.lastRecordingsTo).toBeNull();
  });

  test("Walk B — no log line contains a token-bearing URL", async () => {
    const logged: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = urlFromFetchInput(input);
      if (url.includes("/v2/users/me/meetings")) {
        return new Response(JSON.stringify({ meetings: [], next_page_token: "" }), { status: 200 });
      }
      if (url.includes("/v2/users/me/recordings")) {
        return new Response(
          JSON.stringify({
            meetings: [makeRecording({ meetingId: 800, uuid: "uuid-800", fileId: "tx-err" })],
            next_page_token: "",
          }),
          { status: 200 },
        );
      }
      return new Response("bad gateway", { status: 502 });
    }) as typeof fetch;

    const db = createMemoryIndexDb();
    const ctxVault = makeZoomVault("supersecrettoken");
    // A logger that records every formatted log line into `logged`.
    const ctx = {
      db,
      vault: ctxVault,
      // This literal is cast with `as unknown as`, so the compiler cannot tell it is missing a
      // capability — it was the ONLY site in the migration the type system could not catch.
      ...boundTestCapabilities(db, ctxVault, "zoom"),
      rateLimiter: new ProviderRateLimiter(),
      depth: "full",
      logger: {
        info: (...args: unknown[]) => logged.push(JSON.stringify(args)),
        warn: (...args: unknown[]) => logged.push(JSON.stringify(args)),
        error: (...args: unknown[]) => logged.push(JSON.stringify(args)),
        debug: (...args: unknown[]) => logged.push(JSON.stringify(args)),
        trace: (...args: unknown[]) => logged.push(JSON.stringify(args)),
        fatal: (...args: unknown[]) => logged.push(JSON.stringify(args)),
        child: () => ctx.logger,
        level: "silent",
      },
    } as unknown as Parameters<ReturnType<typeof createZoomSyncable>["sync"]>[0];
    const sync = createZoomSyncable({ ensureZoomMcpRunning: async () => {} });
    await sync.sync(ctx, null);

    // The download URL is never logged — only the meeting_uuid + file_id + status are.
    for (const line of logged) {
      expect(line.includes("transcript-download")).toBe(false);
      expect(line.includes("supersecrettoken")).toBe(false);
    }
  });
});
