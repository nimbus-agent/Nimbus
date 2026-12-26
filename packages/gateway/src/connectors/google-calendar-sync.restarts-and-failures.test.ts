import { afterEach, describe, expect, test } from "bun:test";
import { RateLimitError, UnauthenticatedError } from "../sync/types.ts";
import { registerGlobalFetchRestore } from "../testing/bun-test-support.ts";
import { decodeGoogleCalendarCursor } from "./google-calendar-sync.ts";
import { GoogleHttpError } from "./google-sync-shared.ts";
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

describe("Google Calendar 410 restart", () => {
  test("drops the entry and re-fetches that calendar in full in the same run; others keep theirs", async () => {
    const { db, run } = await setup();
    let calls = 0;
    install({
      calendars: listOf({ id: "a@x.com" }, { id: "b@x.com" }),
      events: {
        "a@x.com": (url) => {
          calls += 1;
          if (url.searchParams.has("syncToken")) return json({ error: { message: "gone" } }, 410);
          return json({ items: [gEvent("a1", 2)], nextSyncToken: "A2" });
        },
        "b@x.com": eventPages({ items: [], sync: "B2" }),
      },
    });
    const r = await run(
      cursorOf({
        "a@x.com": { windowStart: WINDOW_START, syncToken: "A1" },
        "b@x.com": { windowStart: WINDOW_START, syncToken: "B1" },
      }),
    );
    expect(calls).toBe(2);
    const aRequests = requests.filter((u) => u.pathname.includes("a%40x.com"));
    expect(aRequests[0]?.searchParams.get("syncToken")).toBe("A1");
    expect(aRequests[1]?.searchParams.has("syncToken")).toBe(false);
    expect(aRequests[1]?.searchParams.has("timeMin")).toBe(true);
    expect(rows(db)).toEqual(["a@x.com|a1"]);
    const dec = decodeGoogleCalendarCursor(r.cursor);
    expect(dec?.calendars["a@x.com"]?.syncToken).toBe("A2");
    expect(dec?.calendars["b@x.com"]?.syncToken).toBe("B2");
  });

  test("a second 410 in one run does not loop", async () => {
    const { run } = await setup();
    let calls = 0;
    install({
      calendars: listOf({ id: "a@x.com" }),
      events: {
        "a@x.com": () => {
          calls += 1;
          return json({}, 410);
        },
      },
    });
    await expect(
      run(cursorOf({ "a@x.com": { windowStart: WINDOW_START, syncToken: "A1" } })),
    ).rejects.toBeInstanceOf(GoogleHttpError);
    expect(calls).toBe(2);
  });
});

describe("Google Calendar window re-anchor", () => {
  test("an entry older than 7 days is re-fetched in full with a new window, then swept per calendar", async () => {
    const { db, run } = await setup();
    // seed: stale rows in both calendars, an aged-out one in a, and one in b (not re-anchored this run)
    install({
      calendars: listOf({ id: "a@x.com" }, { id: "b@x.com" }),
      events: {
        "a@x.com": eventPages({
          items: [gEvent("gone-upstream", 3), gEvent("aged", -20), gEvent("kept", 4)],
          sync: "A1",
        }),
        "b@x.com": eventPages({ items: [gEvent("b1", 3)], sync: "B1" }),
      },
    });
    await run(null);
    expect(rows(db)).toEqual([
      "a@x.com|aged",
      "a@x.com|gone-upstream",
      "a@x.com|kept",
      "b@x.com|b1",
    ]);
    const later = NOW + 8 * DAY;
    install({
      calendars: listOf({ id: "a@x.com" }, { id: "b@x.com" }),
      events: {
        "a@x.com": eventPages({ items: [gEvent("kept", 24 * 8 + 4)], sync: "A2" }),
        "b@x.com": eventPages({ items: [], sync: "B2" }),
      },
    });
    const r = await run(
      cursorOf({
        "a@x.com": { windowStart: WINDOW_START, syncToken: "A1" },
        "b@x.com": { windowStart: later - 2 * DAY, syncToken: "B1" },
      }),
      later,
    );
    const aReq = requests.find((u) => u.pathname.includes("a%40x.com"));
    expect(aReq?.searchParams.get("timeMin")).toBe(new Date(later - DAY).toISOString());
    expect(aReq?.searchParams.has("syncToken")).toBe(false);
    const bReq = requests.find((u) => u.pathname.includes("b%40x.com"));
    expect(bReq?.searchParams.get("syncToken")).toBe("B1");
    // a's removed-upstream and aged-out rows are swept; b is untouched
    expect(rows(db)).toEqual(["a@x.com|kept", "b@x.com|b1"]);
    expect(r.itemsDeleted).toBe(2);
    expect(decodeGoogleCalendarCursor(r.cursor)?.calendars["a@x.com"]).toEqual({
      windowStart: later - DAY,
      syncToken: "A2",
    });
  });
});

describe("Google Calendar page cap", () => {
  test("11 pages of a full fetch: 10 drained, the entry keeps pageToken, no sweep; the resume prunes only aged-out rows", async () => {
    const { db, run } = await setup();
    // a stale row that a sweep would remove, and an aged-out one that only the resumed prune removes
    // (seeded by an earlier run, whose window still held it)
    install({
      calendars: listOf({ id: "c@x.com" }),
      events: {
        "c@x.com": eventPages({ items: [gEvent("stale", 3), gEvent("ancient", -50)], sync: "S0" }),
      },
    });
    await run(null, NOW - 3 * DAY);
    expect(rows(db)).toEqual(["c@x.com|ancient", "c@x.com|stale"]);

    const pages = Array.from({ length: 10 }, (_, i) => ({
      items: i === 0 ? [gEvent("p0", 2)] : [],
      next: `t${String(i)}`,
    }));
    install({ calendars: listOf({ id: "c@x.com" }), events: { "c@x.com": eventPages(...pages) } });
    const r = await run(null);
    expect(requests.filter((u) => u.pathname.includes("c%40x.com"))).toHaveLength(10);
    expect(r.hasMore).toBe(true);
    const entry = decodeGoogleCalendarCursor(r.cursor)?.calendars["c@x.com"];
    expect(entry).toEqual({ windowStart: WINDOW_START, pageToken: "t9" });
    // no sweep: the stale row survives the gap
    expect(rows(db)).toContain("c@x.com|stale");

    install({
      calendars: listOf({ id: "c@x.com" }),
      events: { "c@x.com": eventPages({ items: [gEvent("p10", 4)], sync: "S1" }) },
    });
    const r2 = await run(r.cursor);
    const resume = requests.find((u) => u.pathname.includes("c%40x.com"));
    expect(resume?.searchParams.get("pageToken")).toBe("t9");
    expect(resume?.searchParams.get("timeMin")).toBe(new Date(WINDOW_START).toISOString());
    expect(r2.hasMore).toBe(false);
    // prune of end_ms < windowStart only: the ancient row goes, the stale in-window row stays
    expect(rows(db)).toEqual(["c@x.com|p0", "c@x.com|p10", "c@x.com|stale"]);
  });

  test("the shared run budget leaves later calendars for the next run, keeping their entries", async () => {
    const { run } = await setup();
    const cals = Array.from({ length: 4 }, (_, i) => ({ id: `c${String(i)}@x.com` }));
    const events: Record<string, (u: URL) => Response> = {};
    for (const c of cals) {
      events[c.id] = eventPages(
        ...Array.from({ length: 4 }, (_, i) => ({ items: [], next: `n${String(i)}` })),
        { items: [], sync: "done" },
      );
    }
    install({ calendars: listOf(...cals), events });
    const prior = { windowStart: WINDOW_START, syncToken: "old" };
    const r = await run(cursorOf({ "c3@x.com": prior }));
    expect(r.hasMore).toBe(true);
    // 12 pages: c0 takes 5, c1 takes 5, c2 gets 2 (cut), c3 is not reached and keeps its prior entry
    const dec = decodeGoogleCalendarCursor(r.cursor);
    expect(dec?.calendars["c3@x.com"]).toEqual(prior);
    expect(dec?.calendars["c2@x.com"]?.pageToken).toBeDefined();
    expect(requests.filter((u) => u.pathname.includes("events"))).toHaveLength(12);
  });
});

describe("Google Calendar departed calendars", () => {
  test("a calendar that left the selection has its rows deleted and its entry dropped", async () => {
    const { db, run } = await setup();
    install({
      calendars: listOf({ id: "a@x.com" }, { id: "b@x.com" }),
      events: {
        "a@x.com": eventPages({ items: [gEvent("a1", 2)], sync: "A1" }),
        "b@x.com": eventPages({ items: [gEvent("b1", 2)], sync: "B1" }),
      },
    });
    const first = await run(null);
    install({
      calendars: listOf({ id: "a@x.com" }),
      events: { "a@x.com": eventPages({ items: [], sync: "A2" }) },
    });
    const r = await run(first.cursor);
    expect(rows(db)).toEqual(["a@x.com|a1"]);
    expect(r.itemsDeleted).toBe(1);
    expect(Object.keys(decodeGoogleCalendarCursor(r.cursor)?.calendars ?? {})).toEqual(["a@x.com"]);
  });

  test("a failed calendar list throws before anything is removed", async () => {
    const { db, run } = await setup();
    install({
      calendars: listOf({ id: "a@x.com" }),
      events: { "a@x.com": eventPages({ items: [gEvent("a1", 2)], sync: "A1" }) },
    });
    const first = await run(null);
    install({ calendars: () => json({}, 500) });
    await expect(run(first.cursor)).rejects.toBeInstanceOf(GoogleHttpError);
    expect(rows(db)).toEqual(["a@x.com|a1"]);
  });
});

describe("Google Calendar failure isolation", () => {
  test("a 403 and a 404 on one calendar warn and keep its entry; the others sync", async () => {
    const { db, run, warnings } = await setup();
    install({
      calendars: listOf({ id: "a@x.com" }, { id: "b@x.com" }, { id: "c@x.com" }),
      events: {
        "a@x.com": () => json({ error: { message: "forbidden" } }, 403),
        "b@x.com": () => json({ error: { message: "nf" } }, 404),
        "c@x.com": eventPages({ items: [gEvent("c1", 2)], sync: "C1" }),
      },
    });
    const prior = { windowStart: WINDOW_START, syncToken: "A-old" };
    const r = await run(cursorOf({ "a@x.com": prior }));
    expect(rows(db)).toEqual(["c@x.com|c1"]);
    const dec = decodeGoogleCalendarCursor(r.cursor);
    expect(dec?.calendars["a@x.com"]).toEqual(prior);
    expect(dec?.calendars["b@x.com"]).toBeUndefined();
    expect(dec?.calendars["c@x.com"]?.syncToken).toBe("C1");
    expect(warnings.filter((w) => w.includes("refused"))).toHaveLength(2);
    expect(warnings.join(" ")).not.toContain("forbidden");
  });

  test("a 500 rethrows; a quota answer is a RateLimitError; a 401 an UnauthenticatedError", async () => {
    const failing = async (status: number, body: unknown): Promise<unknown> => {
      const { run } = await setup();
      install({
        calendars: listOf({ id: "a@x.com" }),
        events: { "a@x.com": () => json(body, status) },
      });
      return run(null).catch((e: unknown) => e);
    };
    expect(await failing(500, {})).toMatchObject({ status: 500 });
    expect(await failing(429, {})).toBeInstanceOf(RateLimitError);
    // Not a calendar the owner may not read, which is skipped: the whole run waits.
    const quota = { error: { errors: [{ reason: "rateLimitExceeded" }] } };
    expect(await failing(403, quota)).toBeInstanceOf(RateLimitError);
    const { run } = await setup();
    install({ calendars: listOf({ id: "a@x.com" }), events: { "a@x.com": () => json({}, 401) } });
    await expect(run(null)).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  test("the same event id in two calendars yields two rows; cancelling it in one leaves the other", async () => {
    const { db, run } = await setup();
    install({
      calendars: listOf({ id: "a@x.com" }, { id: "b@x.com" }),
      events: {
        "a@x.com": eventPages({ items: [gEvent("same", 2)], sync: "A1" }),
        "b@x.com": eventPages({ items: [gEvent("same", 2)], sync: "B1" }),
      },
    });
    const first = await run(null);
    expect(rows(db)).toEqual(["a@x.com|same", "b@x.com|same"]);
    install({
      calendars: listOf({ id: "a@x.com" }, { id: "b@x.com" }),
      events: {
        "a@x.com": eventPages({ items: [{ id: "same", status: "cancelled" }], sync: "A2" }),
        "b@x.com": eventPages({ items: [], sync: "B2" }),
      },
    });
    await run(first.cursor);
    expect(rows(db)).toEqual(["b@x.com|same"]);
  });
});
