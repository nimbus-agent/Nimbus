/**
 * Tests for the Apple (iCloud Mail + Calendar) gateway sync.
 *
 * Uses a real in-memory SQLite index (via createMemoryIndexDb) and fake
 * fetchers — no real IMAP/CalDAV sockets are opened.
 *
 * Coverage targets:
 *  - Happy path: two messages are fetched and upserted as `apple:email` rows.
 *  - Correct external_id: prefers RFC message-id; falls back to mailbox:uv:uid.
 *  - Preview cap: body_preview is at most 2000 chars.
 *  - loadMailConfig null path: returns null when creds are absent → sync is a noop.
 *  - loadMailConfig uses fixed iCloud IMAP constants (host, port, secure).
 *  - loadMailConfig mailbox fallback: defaults to "INBOX" when vault key absent.
 *  - Calendar pass: apple:event rows land alongside apple:email rows.
 *  - Calendar pass: override events keyed by uid:recurrenceId.
 *  - Calendar pass: attendee metadata stored correctly.
 *  - Calendar pass: fetch error degrades gracefully (mail result preserved).
 *  - Calendar pass: skipped when CalDAV creds absent.
 */
import { describe, expect, test } from "bun:test";
import { SyncRequestFailedError } from "../sync/types.ts";
import { type AppleSyncableOptions, createAppleSyncable, loadMailConfig } from "./apple-sync.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  expectServiceItemCount,
  expectSyncNoopResult,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import type { ImapFetchOutcome } from "./imap-sync.ts";
import {
  credsVault,
  emptyVault,
  fakeEventFetcher,
  fakeFetcher,
  makeMessage,
  noopEventFetcher,
} from "./testing/apple-sync.test-helpers.ts";

/** A fake IMAP fetcher that returns `{ ok: false }` to simulate a connection error. */
function errorFetcher(): AppleSyncableOptions["fetchMessages"] {
  return async (_config, _limit): Promise<ImapFetchOutcome> => ({
    ok: false,
    error: "IMAP connection refused",
  });
}

// ─── loadMailConfig ────────────────────────────────────────────────────────────

describe("loadMailConfig", () => {
  test("returns null when icloud_email is absent", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({
      "apple.icloud_email": null,
      "apple.icloud_app_password": "xxxx-yyyy-zzzz-aaaa",
    });
    const result = await loadMailConfig(syncTestContext(db, vault, "apple"));
    expect(result).toBeNull();
  });

  test("returns null when icloud_app_password is absent", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({
      "apple.icloud_email": "user@icloud.com",
      "apple.icloud_app_password": null,
    });
    const result = await loadMailConfig(syncTestContext(db, vault, "apple"));
    expect(result).toBeNull();
  });

  test("returns null when icloud_email is empty string", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({
      "apple.icloud_email": "",
      "apple.icloud_app_password": "xxxx-yyyy-zzzz-aaaa",
    });
    const result = await loadMailConfig(syncTestContext(db, vault, "apple"));
    expect(result).toBeNull();
  });

  test("returns null when icloud_app_password is empty string", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({
      "apple.icloud_email": "user@icloud.com",
      "apple.icloud_app_password": "",
    });
    const result = await loadMailConfig(syncTestContext(db, vault, "apple"));
    expect(result).toBeNull();
  });

  test("returns fixed iCloud IMAP config when both secrets are present", async () => {
    const db = createMemoryIndexDb();
    const vault = credsVault();
    const result = await loadMailConfig(syncTestContext(db, vault, "apple"));
    expect(result).not.toBeNull();
    expect(result?.host).toBe("imap.mail.me.com");
    expect(result?.port).toBe(993);
    expect(result?.secure).toBe(true);
    expect(result?.username).toBe("user@icloud.com");
    expect(result?.password).toBe("xxxx-yyyy-zzzz-aaaa");
  });

  test("defaults mailbox to INBOX when apple.mailbox is absent", async () => {
    const db = createMemoryIndexDb();
    const vault = credsVault();
    const result = await loadMailConfig(syncTestContext(db, vault, "apple"));
    expect(result?.mailbox).toBe("INBOX");
  });

  test("uses configured mailbox when apple.mailbox is set", async () => {
    const db = createMemoryIndexDb();
    const vault = createStubVault({
      "apple.icloud_email": "user@icloud.com",
      "apple.icloud_app_password": "xxxx-yyyy-zzzz-aaaa",
      "apple.mailbox": "Archive",
    });
    const result = await loadMailConfig(syncTestContext(db, vault, "apple"));
    expect(result?.mailbox).toBe("Archive");
  });
});

// ─── createAppleSyncable — mail path ─────────────────────────────────────────

describe("createAppleSyncable (mail path)", () => {
  test("serviceId is 'apple'", () => {
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([]),
      fetchEvents: noopEventFetcher(),
    });
    expect(syncable.serviceId).toBe("apple");
  });

  test("noop when vault creds are absent (no rows upserted, null cursor)", async () => {
    const db = createMemoryIndexDb();
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([makeMessage()]),
      fetchEvents: noopEventFetcher(),
    });
    const r = await syncable.sync(syncTestContext(db, emptyVault(), "apple"), null);
    expectSyncNoopResult(r);
    expectServiceItemCount(db, "apple", 0);
  });

  test("upserts two apple:email rows on happy path", async () => {
    const db = createMemoryIndexDb();
    const messages = [
      makeMessage({ uid: 1, messageId: "<m1@icloud.com>", subject: "First" }),
      makeMessage({ uid: 2, messageId: "<m2@icloud.com>", subject: "Second" }),
    ];
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher(messages),
      fetchEvents: noopEventFetcher(),
    });
    const r = await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);
    expect(r.itemsUpserted).toBe(2);
    expectServiceItemCount(db, "apple", 2);
  });

  test("external_id is the RFC message-id when present", async () => {
    const db = createMemoryIndexDb();
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([makeMessage({ messageId: "<unique@icloud.com>" })]),
      fetchEvents: noopEventFetcher(),
    });
    await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);
    const row = db
      .prepare("SELECT external_id FROM item WHERE service = 'apple' AND type = 'email' LIMIT 1")
      .get() as { external_id: string } | undefined;
    expect(row?.external_id).toBe("<unique@icloud.com>");
  });

  test("external_id falls back to mailbox:uidValidity:uid when messageId absent", async () => {
    const db = createMemoryIndexDb();
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([
        makeMessage({ uid: 42, mailbox: "INBOX", uidValidity: "77", messageId: null }),
      ]),
      fetchEvents: noopEventFetcher(),
    });
    await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);
    const row = db
      .prepare("SELECT external_id FROM item WHERE service = 'apple' AND type = 'email' LIMIT 1")
      .get() as { external_id: string } | undefined;
    expect(row?.external_id).toBe("INBOX:77:42");
  });

  test("body_preview is capped at 2000 chars", async () => {
    const db = createMemoryIndexDb();
    const longPreview = "A".repeat(5000);
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([makeMessage({ preview: longPreview })]),
      fetchEvents: noopEventFetcher(),
    });
    await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);
    const row = db
      .prepare("SELECT body_preview FROM item WHERE service = 'apple' AND type = 'email' LIMIT 1")
      .get() as { body_preview: string } | undefined;
    expect((row?.body_preview ?? "").length).toBeLessThanOrEqual(2000);
  });

  test("service column is 'apple' for all upserted rows", async () => {
    const db = createMemoryIndexDb();
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([makeMessage()]),
      fetchEvents: noopEventFetcher(),
    });
    await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);
    const rows = db.prepare("SELECT service FROM item WHERE service = 'apple'").all() as {
      service: string;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.service).toBe("apple");
  });

  test("returns a cursor string on success", async () => {
    const db = createMemoryIndexDb();
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([]),
      fetchEvents: noopEventFetcher(),
    });
    const r = await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);
    expect(typeof r.cursor).toBe("string");
    expect(r.cursor).toContain("nimbus-apple1:");
  });

  test("IMAP fetch error fails the run without the server's text", async () => {
    const db = createMemoryIndexDb();
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: errorFetcher(),
      fetchEvents: noopEventFetcher(),
    });
    await expect(
      syncable.sync(syncTestContext(db, credsVault(), "apple"), "existing-cursor"),
    ).rejects.toThrow(new SyncRequestFailedError("apple mail: the mail server could not be read"));
    expectServiceItemCount(db, "apple", 0);
  });

  test("skips messages that map to null (no messageId and invalid uid)", async () => {
    const db = createMemoryIndexDb();
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([makeMessage({ uid: 0, messageId: null })]),
      fetchEvents: noopEventFetcher(),
    });
    const r = await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);
    expect(r.itemsUpserted).toBe(0);
    expectServiceItemCount(db, "apple", 0);
  });

  test("ensureAppleMcpRunning is called before fetch", async () => {
    const db = createMemoryIndexDb();
    const calls: string[] = [];
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {
        calls.push("ensure");
      },
      fetchMessages: async (config, limit) => {
        calls.push("fetch");
        return fakeFetcher([])(config, limit);
      },
      fetchEvents: noopEventFetcher(),
    });
    await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);
    expect(calls[0]).toBe("ensure");
    expect(calls[1]).toBe("fetch");
  });
});

describe("a failed mail pass", () => {
  test("still indexes the calendar, then fails the run", async () => {
    const db = createMemoryIndexDb();
    const ics = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:ev-1",
      "SUMMARY:Planning",
      "DTSTART:20261226T100000Z",
      "DTEND:20261226T110000Z",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: errorFetcher(),
      fetchEvents: fakeEventFetcher([{ calendar: "home", ics }]),
    });
    await expect(syncable.sync(syncTestContext(db, credsVault(), "apple"), null)).rejects.toThrow(
      "apple mail: the mail server could not be read",
    );
    expectServiceItemCount(db, "apple", 1);
  });
});

test("an error that is not a failed request is not held back for the calendar pass", async () => {
  const db = createMemoryIndexDb();
  const syncable = createAppleSyncable({
    ensureAppleMcpRunning: () => Promise.reject(new Error("no runtime")),
    fetchMessages: errorFetcher(),
    fetchEvents: noopEventFetcher(),
  });
  await expect(syncable.sync(syncTestContext(db, credsVault(), "apple"), null)).rejects.toThrow(
    "no runtime",
  );
});
