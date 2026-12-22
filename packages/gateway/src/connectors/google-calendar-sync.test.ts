import { afterEach, describe, expect, test } from "bun:test";
import {
  createOAuthConnectorTestSetup,
  expectPrefixedCursorCodecRoundTrip,
  registerGlobalFetchRestore,
} from "../testing/bun-test-support.ts";
import {
  createGoogleCalendarSyncable,
  decodeGoogleCalendarCursor,
  encodeGoogleCalendarCursor,
  type GoogleCalendarCursorV1,
} from "./google-calendar-sync.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import {
  cursorOf,
  DAY,
  eventPages,
  gEvent,
  json,
  listOf,
  NOW,
  rows,
  setup,
  setupGoogleCalendarSyncTests,
  WINDOW_START,
} from "./testing/google-calendar-sync.test-helpers.ts";

const { requests, install } = setupGoogleCalendarSyncTests();

registerGlobalFetchRestore(afterEach);

describe("Google Calendar cursor codec", () => {
  test("round trip, with page and sync tokens", () => {
    const samples: GoogleCalendarCursorV1[] = [
      { v: 1, calendars: {} },
      {
        v: 1,
        calendars: { a: { windowStart: 1, syncToken: "s" }, b: { windowStart: 2, pageToken: "p" } },
      },
      { v: 1, calendars: { c: { windowStart: 3, syncToken: "s", pageToken: "p" } } },
    ];
    expectPrefixedCursorCodecRoundTrip(
      samples,
      encodeGoogleCalendarCursor,
      decodeGoogleCalendarCursor,
      "nimbus-gcal1:",
    );
  });

  test("none, other prefixes, junk and a wrong version decode to undefined", () => {
    expect(decodeGoogleCalendarCursor(null)).toBeUndefined();
    expect(decodeGoogleCalendarCursor("")).toBeUndefined();
    expect(decodeGoogleCalendarCursor("nimbus-OTHER:abc")).toBeUndefined();
    expect(decodeGoogleCalendarCursor("nimbus-gcal1:%%%")).toBeUndefined();
    expect(
      decodeGoogleCalendarCursor(encodeNimbusJsonCursor("nimbus-gcal1:", { v: 2, calendars: {} })),
    ).toBeUndefined();
    expect(
      decodeGoogleCalendarCursor(encodeNimbusJsonCursor("nimbus-gcal1:", { v: 1 })),
    ).toBeUndefined();
    expect(
      decodeGoogleCalendarCursor(encodeNimbusJsonCursor("nimbus-gcal1:", [1])),
    ).toBeUndefined();
  });

  test("entries with a bad windowStart are ignored; empty tokens are dropped; the map is capped at 20", () => {
    const many: Record<string, unknown> = {};
    for (let i = 0; i < 25; i += 1) many[`c${String(i)}`] = { windowStart: i };
    const dec = decodeGoogleCalendarCursor(
      encodeNimbusJsonCursor("nimbus-gcal1:", {
        v: 1,
        calendars: {
          bad: { windowStart: "x" },
          nan: { syncToken: "s" },
          scalar: 5,
          empty: { windowStart: 1, syncToken: "", pageToken: "" },
        },
      }),
    );
    expect(dec?.calendars).toEqual({ empty: { windowStart: 1 } });
    const capped = decodeGoogleCalendarCursor(
      encodeNimbusJsonCursor("nimbus-gcal1:", { v: 1, calendars: many }),
    );
    expect(Object.keys(capped?.calendars ?? {})).toHaveLength(20);
  });
});

describe("Google Calendar first sync", () => {
  test("lists with minAccessRole=reader, skips unselected, hidden, deleted and pipe ids, primary first", async () => {
    const { db, run } = await setup();
    install({
      calendars: listOf(
        { id: "team@x.com", summary: "Team", selected: true },
        { id: "me@x.com", summary: "Me", primary: true },
        { id: "off@x.com", selected: false },
        { id: "hid@x.com", hidden: true },
        { id: "del@x.com", deleted: true },
        { id: "pipe|id", summary: "pipe" },
        { summary: "no id" },
      ),
      events: {
        "me@x.com": eventPages({ items: [gEvent("e1", 2)], sync: "S-me" }),
        "team@x.com": eventPages({
          items: [gEvent("e2", 3, { status: "tentative" })],
          sync: "S-team",
        }),
      },
    });
    const r = await run(null);
    const list = requests[0];
    expect(list?.searchParams.get("maxResults")).toBe("250");
    expect(list?.searchParams.get("minAccessRole")).toBe("reader");
    expect(
      requests.map((u) =>
        u.pathname.endsWith("/calendarList")
          ? "calendarList"
          : decodeURIComponent(u.pathname.split("/")[4] ?? ""),
      ),
    ).toEqual(["calendarList", "me@x.com", "team@x.com"]);
    expect(r.itemsUpserted).toBe(2);
    expect(r.hasMore).toBe(false);
    expect(rows(db)).toEqual(["me@x.com|e1", "team@x.com|e2"]);
    const meta = JSON.parse(
      (
        db.query("SELECT metadata FROM item WHERE external_id = ?").get("team@x.com|e2") as {
          metadata: string;
        }
      ).metadata,
    ) as Record<string, unknown>;
    for (const k of [
      "start_ms",
      "end_ms",
      "all_day",
      "status",
      "self_response",
      "organizer_email",
      "attendee_count",
    ]) {
      expect(k in meta, k).toBe(true);
    }
    expect(meta["status"]).toBe("tentative");
    expect(meta["calendar_name"]).toBe("Team");
    const dec = decodeGoogleCalendarCursor(r.cursor);
    expect(dec?.calendars["me@x.com"]).toEqual({ windowStart: WINDOW_START, syncToken: "S-me" });
    const ev = requests[1];
    expect(ev?.searchParams.get("timeMin")).toBe(new Date(WINDOW_START).toISOString());
    expect(ev?.searchParams.get("timeMax")).toBe(new Date(WINDOW_START + 31 * DAY).toISOString());
    expect(ev?.searchParams.get("singleEvents")).toBe("true");
    expect(ev?.searchParams.has("orderBy")).toBe(false);
    expect(ev?.searchParams.has("showDeleted")).toBe(false);
    expect(ev?.searchParams.has("syncToken")).toBe(false);
    expect(r.bytesTransferred).toBeGreaterThan(0);
  });

  test("more than 20 selected calendars: 20 are synced, the primary first, and a warning is logged", async () => {
    const { run, warnings } = await setup();
    const cals = Array.from({ length: 22 }, (_, i) => ({ id: `c${String(i)}@x.com` }));
    cals.push({ id: "prim@x.com", primary: true } as never);
    const events: Record<string, (u: URL) => Response> = {};
    for (const c of cals) events[c.id] = eventPages({ items: [], sync: "s" });
    install({ calendars: listOf(...cals), events });
    // 20 calendars exceed the per-run page budget (12): only some are reached, hasMore is set.
    const r = await run(null);
    expect(warnings.some((w) => w.includes("more Google calendars"))).toBe(true);
    expect(requests[1]?.pathname).toContain("prim%40x.com");
    expect(r.hasMore).toBe(true);
  });

  test("a list with a second page logs a warning and is not followed", async () => {
    const { run, warnings } = await setup();
    install({
      calendars: () => json({ items: [], nextPageToken: "more" }),
      events: {},
    });
    await run(null);
    expect(requests).toHaveLength(1);
    expect(warnings.some((w) => w.includes("more than one page"))).toBe(true);
  });

  test("a non-record list body and a non-array items are tolerated", async () => {
    const { run } = await setup();
    install({ calendars: () => json(["x"]) });
    const r = await run(null);
    expect(r.itemsUpserted).toBe(0);
    expect(decodeGoogleCalendarCursor(r.cursor)?.calendars).toEqual({});
  });
});

describe("Google Calendar incremental pass", () => {
  test("sends the syncToken and none of timeMin, timeMax, orderBy; cancelled and out-of-window rows are deleted", async () => {
    const { db, run } = await setup();
    install({
      calendars: listOf({ id: "c@x.com" }),
      events: {
        "c@x.com": eventPages({
          items: [
            gEvent("keep", 1),
            gEvent("cancel", 2),
            gEvent("old", -80),
            gEvent("far", 24 * 40),
          ],
          sync: "S1",
        }),
      },
    });
    await run(null);
    // seed rows that the incremental pass will drop (cancelled, aged out, too far)
    expect(rows(db)).toEqual(["c@x.com|cancel", "c@x.com|keep"]);
    install({
      calendars: listOf({ id: "c@x.com" }),
      events: {
        "c@x.com": eventPages({
          items: [
            { id: "cancel", status: "cancelled" },
            { id: "never-indexed", status: "cancelled" },
            gEvent("keep", 1, { summary: "Renamed" }),
            gEvent("far", 24 * 40),
            gEvent("fresh", 5),
          ],
          sync: "S2",
        }),
      },
    });
    const r = await run(
      cursorOf({ "c@x.com": { windowStart: WINDOW_START, syncToken: "S1" } }),
      NOW + 3_600_000,
    );
    const ev = requests[1];
    expect(ev?.searchParams.get("syncToken")).toBe("S1");
    for (const k of ["timeMin", "timeMax", "orderBy"])
      expect(ev?.searchParams.has(k), k).toBe(false);
    expect(r.itemsDeleted).toBe(1);
    expect(r.itemsUpserted).toBe(2);
    expect(rows(db)).toEqual(["c@x.com|fresh", "c@x.com|keep"]);
    expect(decodeGoogleCalendarCursor(r.cursor)?.calendars["c@x.com"]).toEqual({
      windowStart: WINDOW_START,
      syncToken: "S2",
    });
  });

  test("an event outside the window that is indexed is removed by the incremental pass", async () => {
    const { db, run } = await setup();
    install({
      calendars: listOf({ id: "c@x.com" }),
      events: { "c@x.com": eventPages({ items: [gEvent("moved", 5)], sync: "S1" }) },
    });
    await run(null);
    install({
      calendars: listOf({ id: "c@x.com" }),
      events: { "c@x.com": eventPages({ items: [gEvent("moved", 24 * 45)], sync: "S2" }) },
    });
    const r = await run(cursorOf({ "c@x.com": { windowStart: WINDOW_START, syncToken: "S1" } }));
    expect(r.itemsDeleted).toBe(1);
    expect(rows(db)).toEqual([]);
  });

  test("an incremental page that runs out of budget keeps the sync token and the page token", async () => {
    const { run } = await setup();
    const pages = Array.from({ length: 12 }, (_, i) => ({ items: [], next: `p${String(i)}` }));
    install({
      calendars: listOf({ id: "c@x.com" }),
      events: { "c@x.com": eventPages(...pages) },
    });
    const r = await run(cursorOf({ "c@x.com": { windowStart: WINDOW_START, syncToken: "S1" } }));
    expect(r.hasMore).toBe(true);
    const entry = decodeGoogleCalendarCursor(r.cursor)?.calendars["c@x.com"];
    expect(entry?.syncToken).toBe("S1");
    expect(entry?.pageToken).toBe("p9");
    // resume: the stored page token and sync token are sent together
    install({
      calendars: listOf({ id: "c@x.com" }),
      events: { "c@x.com": eventPages({ items: [], sync: "S2" }) },
    });
    const r2 = await run(r.cursor);
    expect(requests[1]?.searchParams.get("syncToken")).toBe("S1");
    expect(requests[1]?.searchParams.get("pageToken")).toBe("p9");
    expect(r2.hasMore).toBe(false);
    expect(decodeGoogleCalendarCursor(r2.cursor)?.calendars["c@x.com"]?.syncToken).toBe("S2");
  });
});

describe("Google Calendar syncable shape", () => {
  test("declares its service, a 5 minute interval, and takes no mesh option", () => {
    const s = createGoogleCalendarSyncable();
    expect(s.serviceId).toBe("google_calendar");
    expect(s.defaultIntervalMs).toBe(5 * 60 * 1000);
    expect(createGoogleCalendarSyncable.length).toBeLessThanOrEqual(1);
  });

  test("defaults the clock and the zone", async () => {
    const { ctx } = await setup();
    install({ calendars: listOf() });
    const r = await createGoogleCalendarSyncable().sync(ctx, null);
    expect(r.itemsUpserted).toBe(0);
  });

  test("an unconfigured vault throws the not-configured error and makes no request", async () => {
    const { db: _db, ctx } = await (async () => {
      const { db, ctx: c } = await createOAuthConnectorTestSetup("google", "google_calendar");
      return { db, ctx: c };
    })();
    // only the shared key exists: Calendar is own-key-only, so it is not configured
    install({});
    await expect(createGoogleCalendarSyncable().sync(ctx, null)).rejects.toThrow(/not configured/);
    expect(requests).toHaveLength(0);
  });
});
