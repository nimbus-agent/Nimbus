import { afterEach, describe, expect, test } from "bun:test";
import { itemPrimaryKey } from "../index/item-store.ts";
import { UnauthenticatedError } from "../sync/types.ts";
import {
  createOAuthConnectorTestSetup,
  registerGlobalFetchRestore,
} from "../testing/bun-test-support.ts";
import { createGoogleMeetSyncable } from "./google-meet-sync.ts";
import { meetFetch } from "./testing/google-meet-sync.test-helpers.ts";

// ---------------------------------------------------------------------------
// Participant detail (issue #893)
// ---------------------------------------------------------------------------

function oneRecord(): Response {
  return new Response(
    JSON.stringify({
      conferenceRecords: [
        {
          name: "conferenceRecords/c1",
          startTime: "2024-01-02T09:00:00Z",
          endTime: "2024-01-02T10:00:00Z",
          space: "spaces/s1",
        },
      ],
    }),
    { status: 200 },
  );
}

function meetingRow(db: {
  query: (sql: string) => { get: (id: string) => unknown };
}): { title: string; body_preview: string | null; metadata: string } | undefined {
  return db
    .query("SELECT title, body_preview, metadata FROM item WHERE id = ?")
    .get(itemPrimaryKey("google_meet", "c1")) as
    | { title: string; body_preview: string | null; metadata: string }
    | undefined;
}

describe("createGoogleMeetSyncable — participants", () => {
  registerGlobalFetchRestore(afterEach);

  test("fetches the roster per record and stores it on the meeting item", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "google_meet");
    const syncable = createGoogleMeetSyncable({ ensureGoogleMcpRunning: async () => {} });
    const participantUrls: string[] = [];

    globalThis.fetch = meetFetch({
      records: oneRecord,
      participants: (url) => {
        participantUrls.push(url);
        return new Response(
          JSON.stringify({
            participants: [
              {
                name: "conferenceRecords/c1/participants/p1",
                earliestStartTime: "2024-01-02T09:01:00Z",
                latestEndTime: "2024-01-02T09:59:00Z",
                signedinUser: { user: "users/1", displayName: "Ada Lovelace" },
              },
              { anonymousUser: { displayName: "Guest" } },
            ],
            totalSize: 2,
          }),
          { status: 200 },
        );
      },
    });

    const r = await syncable.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);

    expect(participantUrls).toHaveLength(1);
    expect(participantUrls[0]).toContain(
      "https://meet.googleapis.com/v2/conferenceRecords/c1/participants",
    );
    expect(participantUrls[0]).toContain("pageSize=100");

    const row = meetingRow(db);
    expect(row?.title).toBe("Meeting with Ada Lovelace, Guest — 2024-01-02");
    expect(row?.body_preview).toBe("Ada Lovelace, Guest");
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["participants"]).toEqual([
      { kind: "signed_in", id: "users/1", displayName: "Ada Lovelace" },
      { kind: "anonymous", id: null, displayName: "Guest" },
    ]);
    expect(meta["participantCount"]).toBe(2);
  });

  test("join/leave times never reach the indexed row", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "google_meet");
    const syncable = createGoogleMeetSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = meetFetch({
      records: oneRecord,
      participants: () =>
        new Response(
          JSON.stringify({
            participants: [
              {
                name: "conferenceRecords/c1/participants/p1",
                earliestStartTime: "2024-01-02T09:01:00Z",
                latestEndTime: "2024-01-02T09:59:00Z",
                signedinUser: { user: "users/1", displayName: "Ada Lovelace" },
              },
            ],
            totalSize: 1,
          }),
          { status: 200 },
        ),
    });

    await syncable.sync(ctx, null);
    const meta = meetingRow(db)?.metadata ?? "";
    expect(meta).toContain("Ada Lovelace");
    expect(meta).not.toContain("2024-01-02T09:01:00Z");
    expect(meta).not.toContain("2024-01-02T09:59:00Z");
    expect(meta).not.toContain("participants/p1");
  });

  test("totalSize larger than the stored roster drives the `+N` remainder", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "google_meet");
    const syncable = createGoogleMeetSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = meetFetch({
      records: oneRecord,
      participants: () =>
        new Response(
          JSON.stringify({
            participants: ["Ada", "Grace", "Alan"].map((n, i) => ({
              signedinUser: { user: `users/${String(i)}`, displayName: n },
            })),
            totalSize: 40,
          }),
          { status: 200 },
        ),
    });

    await syncable.sync(ctx, null);
    const row = meetingRow(db);
    expect(row?.title).toBe("Meeting with Ada, Grace, Alan +37 — 2024-01-02");
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["participantCount"]).toBe(40);
  });

  test("a nonsense totalSize falls back to the stored roster length", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "google_meet");
    const syncable = createGoogleMeetSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = meetFetch({
      records: oneRecord,
      participants: () =>
        new Response(
          JSON.stringify({
            participants: [{ signedinUser: { user: "users/1", displayName: "Ada" } }],
            // Smaller than the returned list, and the wrong type in a second run.
            totalSize: 0,
          }),
          { status: 200 },
        ),
    });

    await syncable.sync(ctx, null);
    const meta = JSON.parse(meetingRow(db)?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["participantCount"]).toBe(1);
  });

  test("a missing participants key yields an empty roster and the v1 title", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "google_meet");
    const syncable = createGoogleMeetSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = meetFetch({
      records: oneRecord,
      participants: () => new Response(JSON.stringify({}), { status: 200 }),
    });

    const r = await syncable.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    const row = meetingRow(db);
    expect(row?.title).toBe("Meeting 2024-01-02");
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["participants"]).toEqual([]);
    expect(meta["participantCount"]).toBe(0);
  });

  test("a 403 on participants still indexes the conference record", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "google_meet");
    const syncable = createGoogleMeetSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = meetFetch({
      records: oneRecord,
      participants: () =>
        new Response(JSON.stringify({ error: { message: "Insufficient Permission" } }), {
          status: 403,
        }),
    });

    const r = await syncable.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    const row = meetingRow(db);
    expect(row?.title).toBe("Meeting 2024-01-02");
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["participants"]).toEqual([]);
  });

  test("a 401 on participants still surfaces UnauthenticatedError", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("google", "google_meet");
    const syncable = createGoogleMeetSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = meetFetch({
      records: oneRecord,
      participants: () =>
        new Response(JSON.stringify({ error: { message: "Invalid Credentials" } }), {
          status: 401,
        }),
    });

    let caught: unknown;
    try {
      await syncable.sync(ctx, null);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnauthenticatedError);
  });

  test("invalid participants JSON degrades to an empty roster", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "google_meet");
    const syncable = createGoogleMeetSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = meetFetch({
      records: oneRecord,
      participants: () => new Response("{not json", { status: 200 }),
    });

    const r = await syncable.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    const meta = JSON.parse(meetingRow(db)?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["participants"]).toEqual([]);
  });

  test("the stored roster is clipped at 100 names", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("google", "google_meet");
    const syncable = createGoogleMeetSyncable({ ensureGoogleMcpRunning: async () => {} });

    globalThis.fetch = meetFetch({
      records: oneRecord,
      participants: () =>
        new Response(
          JSON.stringify({
            participants: Array.from({ length: 150 }, (_, i) => ({
              signedinUser: { user: `users/${String(i)}`, displayName: `P${String(i)}` },
            })),
            totalSize: 150,
          }),
          { status: 200 },
        ),
    });

    await syncable.sync(ctx, null);
    const meta = JSON.parse(meetingRow(db)?.metadata ?? "{}") as {
      participants: unknown[];
      participantCount: number;
    };
    expect(meta.participants).toHaveLength(100);
    expect(meta.participantCount).toBe(150);
  });
});
