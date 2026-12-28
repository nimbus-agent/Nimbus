import { describe, expect, test } from "bun:test";
import type { AppleEventFetcher, AppleEventFetchOutcome } from "./_lib/apple-caldav-fetch.ts";
import { createAppleSyncable } from "./apple-sync.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  expectServiceItemCount,
  expectSyncNoopResult,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import {
  credsVault,
  emptyVault,
  fakeEventFetcher,
  fakeFetcher,
  makeMessage,
  noopEventFetcher,
} from "./testing/apple-sync.test-helpers.ts";

// ─── ICS Fixtures ─────────────────────────────────────────────────────────────

/**
 * A CalDAV ICS payload with two VEVENTs across two calendars:
 *  - "Work"     → event-work-1 (timed, with an ATTENDEE)
 *  - "Personal" → event-personal-1 (timed) + event-personal-2 (override with RECURRENCE-ID)
 */
const WORK_ICS = [
  "BEGIN:VCALENDAR",
  "BEGIN:VEVENT",
  "UID:event-work-1",
  "SUMMARY:Team standup",
  "DTSTART:20260601T090000Z",
  "DTEND:20260601T091500Z",
  "DTSTAMP:20260531T080000Z",
  "ATTENDEE:mailto:colleague@example.com",
  "STATUS:CONFIRMED",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

const PERSONAL_ICS = [
  "BEGIN:VCALENDAR",
  "BEGIN:VEVENT",
  "UID:event-personal-1",
  "SUMMARY:Doctor appointment",
  "DTSTART:20260602T140000Z",
  "DTEND:20260602T150000Z",
  "DTSTAMP:20260601T100000Z",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:event-personal-1",
  "RECURRENCE-ID:20260609T140000Z",
  "SUMMARY:Doctor appointment (moved)",
  "DTSTART:20260609T160000Z",
  "DTEND:20260609T170000Z",
  "DTSTAMP:20260605T100000Z",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

/** A fake CalDAV fetcher that returns an error. */
function errorEventFetcher(): AppleEventFetcher {
  return async (): Promise<AppleEventFetchOutcome> => ({
    ok: false,
    error: "CalDAV connection refused",
  });
}

// ─── createAppleSyncable — calendar path ──────────────────────────────────────

describe("createAppleSyncable (calendar path)", () => {
  test("apple:event rows land in SQLite alongside apple:email rows", async () => {
    const db = createMemoryIndexDb();
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([makeMessage({ messageId: "<m1@icloud.com>" })]),
      fetchEvents: fakeEventFetcher([
        { calendar: "Work", ics: WORK_ICS },
        { calendar: "Personal", ics: PERSONAL_ICS },
      ]),
    });
    const r = await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);

    // 1 email + 3 events (work-1, personal-1 master, personal-1 override)
    expect(r.itemsUpserted).toBe(4);

    const emailRows = db
      .prepare("SELECT * FROM item WHERE service = 'apple' AND type = 'email'")
      .all();
    expect(emailRows).toHaveLength(1);

    const eventRows = db
      .prepare("SELECT * FROM item WHERE service = 'apple' AND type = 'event'")
      .all();
    expect(eventRows).toHaveLength(3);
  });

  test("override occurrence has external_id of uid:recurrenceId", async () => {
    const db = createMemoryIndexDb();
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([]),
      fetchEvents: fakeEventFetcher([{ calendar: "Personal", ics: PERSONAL_ICS }]),
    });
    await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);

    const rows = db
      .prepare("SELECT external_id FROM item WHERE service = 'apple' AND type = 'event'")
      .all() as { external_id: string }[];
    const ids = rows.map((r) => r.external_id).sort();
    expect(ids).toContain("event-personal-1");
    expect(ids).toContain("event-personal-1:20260609T140000Z");
  });

  test("attendee emails are stored in metadata", async () => {
    const db = createMemoryIndexDb();
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([]),
      fetchEvents: fakeEventFetcher([{ calendar: "Work", ics: WORK_ICS }]),
    });
    await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);

    const row = db
      .prepare(
        "SELECT metadata FROM item WHERE service = 'apple' AND type = 'event' AND external_id = 'event-work-1'",
      )
      .get() as { metadata: string } | undefined;
    expect(row).not.toBeUndefined();
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(Array.isArray(meta["attendees"])).toBe(true);
    expect(meta["attendees"]).toContain("colleague@example.com");
  });

  test("calendar name is stored in metadata.calendar", async () => {
    const db = createMemoryIndexDb();
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([]),
      fetchEvents: fakeEventFetcher([{ calendar: "Work", ics: WORK_ICS }]),
    });
    await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);

    const row = db
      .prepare("SELECT metadata FROM item WHERE service = 'apple' AND type = 'event' LIMIT 1")
      .get() as { metadata: string } | undefined;
    const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
    expect(meta["calendar"]).toBe("Work");
  });

  test("the calendar pass passes the account address and the per-VEVENT extras to the mapper", async () => {
    const db = createMemoryIndexDb();
    const ics = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:tz-1",
      "SUMMARY:Zoned",
      "DTSTART;TZID=America/New_York:20261111T093000",
      "DTEND;TZID=America/New_York:20261111T103000",
      "ORGANIZER:mailto:boss@icloud.com",
      'ATTENDEE;CN="Last, First";PARTSTAT=ACCEPTED:mailto:User@iCloud.com',
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:tz-1",
      "RECURRENCE-ID;TZID=America/New_York:20261112T093000",
      "DTSTART;TZID=Europe/London:20261112T140000",
      "DURATION:PT2H",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([]),
      fetchEvents: fakeEventFetcher([{ calendar: "Work", ics }]),
    });
    await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);

    const meta = (ext: string): Record<string, unknown> => {
      const row = db
        .prepare("SELECT metadata FROM item WHERE service = 'apple' AND external_id = ?")
        .get(ext) as { metadata: string };
      return JSON.parse(row.metadata) as Record<string, unknown>;
    };
    const master = meta("tz-1");
    expect(master["start_ms"]).toBe(Date.UTC(2026, 10, 11, 14, 30));
    expect(master["end_ms"]).toBe(Date.UTC(2026, 10, 11, 15, 30));
    expect(master["self_response"]).toBe("accepted");
    expect(master["organizer_email"]).toBe("boss@icloud.com");
    const override = meta("tz-1:20261112T093000");
    expect(override["start_ms"]).toBe(Date.UTC(2026, 10, 12, 14, 0));
    expect(override["end_ms"]).toBe(Date.UTC(2026, 10, 12, 16, 0));
    expect(override["self_response"]).toBeNull();
  });

  test("per-calendar cap accumulates across ICS entries for the same calendar", async () => {
    const db = createMemoryIndexDb();
    // Two single-event ICS blobs, same calendar, distinct UIDs (so they don't dedup).
    const evt = (uid: string) =>
      [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        `UID:${uid}`,
        "SUMMARY:Capped event",
        "DTSTART:20260601T090000Z",
        "DTEND:20260601T093000Z",
        "DTSTAMP:20260531T080000Z",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([]),
      fetchEvents: fakeEventFetcher([
        { calendar: "Work", ics: evt("cap-1") },
        { calendar: "Work", ics: evt("cap-2") },
      ]),
    });
    // cal_max_instances=1 → only the first event of "Work" may be indexed, even
    // though it arrives across two separate entries (regression: per-entry reset).
    const vault = createStubVault({
      "apple.icloud_email": "user@icloud.com",
      "apple.icloud_app_password": "xxxx-yyyy-zzzz-aaaa",
      "apple.cal_max_instances": "1",
    });
    await syncable.sync(syncTestContext(db, vault, "apple"), null);

    const eventRows = db
      .prepare("SELECT external_id FROM item WHERE service = 'apple' AND type = 'event'")
      .all();
    expect(eventRows).toHaveLength(1);
  });

  test("CalDAV fetch error: mail result is preserved, calendar rows absent", async () => {
    const db = createMemoryIndexDb();
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([makeMessage({ messageId: "<m1@icloud.com>" })]),
      fetchEvents: errorEventFetcher(),
    });
    const r = await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);

    // Mail pass succeeded: 1 email upserted, cursor is set
    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).not.toBeNull();

    // No calendar rows
    const eventRows = db
      .prepare("SELECT * FROM item WHERE service = 'apple' AND type = 'event'")
      .all();
    expect(eventRows).toHaveLength(0);
  });

  test("calendar pass skipped when creds absent (noop vault)", async () => {
    const db = createMemoryIndexDb();
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([]),
      fetchEvents: noopEventFetcher(),
    });
    // emptyVault has no creds → mail pass is noop, cal pass is skipped
    const r = await syncable.sync(syncTestContext(db, emptyVault(), "apple"), null);
    expectSyncNoopResult(r);
    expectServiceItemCount(db, "apple", 0);
  });

  test("calendar events from two calendars are all indexed", async () => {
    const db = createMemoryIndexDb();
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([]),
      fetchEvents: fakeEventFetcher([
        { calendar: "Work", ics: WORK_ICS },
        { calendar: "Personal", ics: PERSONAL_ICS },
      ]),
    });
    const r = await syncable.sync(syncTestContext(db, credsVault(), "apple"), null);
    // 1 from Work + 2 from Personal (master + override)
    expect(r.itemsUpserted).toBe(3);
    expectServiceItemCount(db, "apple", 3);
  });

  test("maxInstancesPerCalendar cap is honoured", async () => {
    // Build an ICS with 3 events
    const lines = ["BEGIN:VCALENDAR"];
    for (let i = 1; i <= 3; i++) {
      lines.push(
        "BEGIN:VEVENT",
        `UID:cap-event-${i}`,
        `SUMMARY:Event ${i}`,
        `DTSTART:2026060${i}T090000Z`,
        `DTEND:2026060${i}T100000Z`,
        `DTSTAMP:20260531T080000Z`,
        "END:VEVENT",
      );
    }
    lines.push("END:VCALENDAR");
    const manyIcs = lines.join("\r\n");

    const db = createMemoryIndexDb();
    const vault = createStubVault({
      "apple.icloud_email": "user@icloud.com",
      "apple.icloud_app_password": "xxxx-yyyy-zzzz-aaaa",
      // Cap at 2 instances per calendar
      "apple.cal_max_instances": "2",
    });
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([]),
      fetchEvents: fakeEventFetcher([{ calendar: "Test", ics: manyIcs }]),
    });
    const r = await syncable.sync(syncTestContext(db, vault, "apple"), null);
    // Only 2 of the 3 events should be indexed due to the cap
    expect(r.itemsUpserted).toBe(2);
  });
});

describe("createAppleSyncable (calendar pass that throws)", () => {
  test("a calendar fetcher that throws is non-fatal: the mail result is kept and a warning is logged", async () => {
    const db = createMemoryIndexDb();
    const base = syncTestContext(db, credsVault(), "apple");
    const warnings: Array<{ obj: unknown; msg: unknown }> = [];
    const ctx = {
      ...base,
      logger: {
        ...base.logger,
        warn: (obj: unknown, msg?: unknown) => {
          warnings.push({ obj, msg });
        },
      },
    } as typeof base;
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([makeMessage({ messageId: "<throws@icloud.com>" })]),
      fetchEvents: async () => {
        throw new Error("caldav exploded");
      },
    });

    const r = await syncable.sync(ctx, null);

    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).not.toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.obj).toEqual({ serviceId: "apple", err: "caldav exploded" });
    expect(String(warnings[0]?.msg)).toContain("non-fatal");
  });

  test("a non-Error throw is reported as its string form", async () => {
    const db = createMemoryIndexDb();
    const base = syncTestContext(db, credsVault(), "apple");
    const seen: unknown[] = [];
    const ctx = {
      ...base,
      logger: { ...base.logger, warn: (obj: unknown) => void seen.push(obj) },
    } as typeof base;
    const syncable = createAppleSyncable({
      ensureAppleMcpRunning: async () => {},
      fetchMessages: fakeFetcher([]),
      fetchEvents: async () => {
        throw "plain string";
      },
    });
    await syncable.sync(ctx, null);
    expect(seen).toEqual([{ serviceId: "apple", err: "plain string" }]);
  });
});
