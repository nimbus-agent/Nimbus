import { afterEach, describe, expect, test } from "bun:test";
import {
  createOAuthConnectorTestSetup,
  registerGlobalFetchRestore,
  requestUrlString,
} from "../testing/bun-test-support.ts";
import {
  createOutlookSyncable,
  decodeOutlookSyncCursor,
  encodeOutlookSyncCursor,
} from "./outlook-sync.ts";
import { deltaResponse, type FetchInput } from "./testing/outlook-sync.test-helpers.ts";

describe("Outlook sync cursor: outl3 is read as mail-only", () => {
  const MAIL_LINK =
    "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=mid";
  const outl = (prefix: string, payload: unknown): string =>
    `${prefix}${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;

  test("an outl3 cursor decodes to a v2 cursor with the mail link and NO calendar half", () => {
    expect(decodeOutlookSyncCursor(outl("nimbus-outl3:", { v: 1, nextUrl: MAIL_LINK }))).toEqual({
      v: 2,
      mail: { nextUrl: MAIL_LINK },
    });
    expect(decodeOutlookSyncCursor(outl("nimbus-outl3:", { v: 1, nextUrl: null }))).toEqual({
      v: 2,
      mail: { nextUrl: null },
    });
    expect(decodeOutlookSyncCursor(outl("nimbus-outl3:", { v: 1, nextUrl: 5 }))).toBeUndefined();
  });

  test("outl1, outl2 and junk decode to undefined (both streams start fresh)", () => {
    for (const prefix of ["nimbus-outl1:", "nimbus-outl2:"]) {
      expect(decodeOutlookSyncCursor(outl(prefix, { v: 1, nextUrl: MAIL_LINK }))).toBeUndefined();
    }
    expect(decodeOutlookSyncCursor("junk")).toBeUndefined();
    expect(decodeOutlookSyncCursor("nimbus-outl4:%%%")).toBeUndefined();
  });

  test("an outl4 payload with v 1 or a malformed mail half is undefined", () => {
    expect(
      decodeOutlookSyncCursor(outl("nimbus-outl4:", { v: 1, mail: { nextUrl: null } })),
    ).toBeUndefined();
    expect(decodeOutlookSyncCursor(outl("nimbus-outl4:", { v: 2 }))).toBeUndefined();
    expect(
      decodeOutlookSyncCursor(outl("nimbus-outl4:", { v: 2, mail: { nextUrl: 7 } })),
    ).toBeUndefined();
    expect(decodeOutlookSyncCursor(outl("nimbus-outl4:", { v: 2, mail: "x" }))).toBeUndefined();
  });

  test("a malformed calendar half is dropped while the valid mail half is kept", () => {
    const bad = [
      { nextUrl: null, windowStart: "x" },
      { nextUrl: null, windowStart: Number.NaN },
      { nextUrl: 5, windowStart: 1 },
      "nope",
    ];
    for (const calendar of bad) {
      expect(
        decodeOutlookSyncCursor(
          outl("nimbus-outl4:", { v: 2, mail: { nextUrl: MAIL_LINK }, calendar }),
        ),
      ).toEqual({ v: 2, mail: { nextUrl: MAIL_LINK } });
    }
  });
});

describe("Outlook sync with the calendar stream", () => {
  registerGlobalFetchRestore(afterEach);
  const MAIL_LINK =
    "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=mid";
  const MAIL_DELTA =
    "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=M";
  const CAL_DELTA = "https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=C";
  const NOW = Date.UTC(2026, 10, 11, 12);
  const outl3 = (): string =>
    `nimbus-outl3:${Buffer.from(JSON.stringify({ v: 1, nextUrl: MAIL_LINK })).toString("base64url")}`;

  function route(opts: {
    mail?: (url: string) => Response;
    calendar?: (url: string) => Response;
  }): string[] {
    const urls: string[] = [];
    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      // Sent, Archive and the owner's address have their own tests.
      if (/\/mailFolders\/(?:sentitems|archive)\/|\/me\?/.test(url)) return deltaResponse([]);
      urls.push(url);
      if (url.includes("/calendarView/")) {
        return (
          opts.calendar?.(url) ??
          new Response(JSON.stringify({ value: [], "@odata.deltaLink": CAL_DELTA }))
        );
      }
      return opts.mail?.(url) ?? deltaResponse([]);
    }) as typeof fetch;
    return urls;
  }

  const mailPage = (value: unknown[]) =>
    new Response(JSON.stringify({ value, "@odata.deltaLink": MAIL_DELTA }));
  const calPage = (value: unknown[]) =>
    new Response(JSON.stringify({ value, "@odata.deltaLink": CAL_DELTA }));
  const event = (id: string) => ({
    id,
    subject: "e",
    start: { dateTime: "2026-11-11T13:00:00.0000000", timeZone: "UTC" },
    end: { dateTime: "2026-11-11T14:00:00.0000000", timeZone: "UTC" },
  });

  test("one run asks for mail then calendar, sums both results and stores an outl4 cursor with both halves", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({
      ensureMicrosoftMcpRunning: async () => {},
      now: () => NOW,
      zone: "UTC",
    });
    const urls = route({
      mail: () => mailPage([{ id: "m1", subject: "Hi", bodyPreview: "b" }]),
      calendar: () => calPage([event("e1")]),
    });
    const r = await syncable.sync(ctx, null);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("/me/mailFolders/inbox/messages/delta");
    expect(urls[1]).toContain("/me/calendarView/delta");
    expect(r.itemsUpserted).toBe(2);
    expect(r.itemsDeleted).toBe(0);
    expect(r.hasMore).toBe(false);
    expect(r.bytesTransferred).toBeGreaterThan(100);
    const dec = decodeOutlookSyncCursor(r.cursor ?? "");
    expect(dec?.mail.nextUrl).toBe(MAIL_DELTA);
    expect(dec?.calendar?.nextUrl).toBe(CAL_DELTA);
    const types = db
      .query("SELECT type, COUNT(*) AS n FROM item GROUP BY type ORDER BY type")
      .all();
    expect(types).toEqual([
      { type: "email", n: 1 },
      { type: "event", n: 1 },
    ]);
  });

  test("an outl3 cursor continues the stored mail link (mail is NOT reset) and gains a calendar half", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });
    const urls = route({ mail: () => mailPage([]) });
    const r = await syncable.sync(ctx, outl3());
    expect(urls[0]).toBe(MAIL_LINK);
    expect(r.cursor?.startsWith("nimbus-outl4:")).toBe(true);
    const dec = decodeOutlookSyncCursor(r.cursor ?? "");
    expect(dec?.mail.nextUrl).toBe(MAIL_DELTA);
    expect(dec?.calendar?.nextUrl).toBe(CAL_DELTA);
  });

  test("hasMore is true when the mail stream has more, and when the calendar hits its page cap", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({
      ensureMicrosoftMcpRunning: async () => {},
      now: () => NOW,
    });
    route({
      mail: () => new Response(JSON.stringify({ value: [], "@odata.nextLink": MAIL_LINK })),
    });
    const mailMore = await syncable.sync(ctx, null);
    expect(mailMore.hasMore).toBe(true);
    expect(decodeOutlookSyncCursor(mailMore.cursor ?? "")?.mail.nextUrl).toBe(MAIL_LINK);

    route({
      calendar: () =>
        new Response(
          JSON.stringify({
            value: [],
            "@odata.nextLink":
              "https://graph.microsoft.com/v1.0/me/calendarView/delta?$skiptoken=1",
          }),
        ),
    });
    const calMore = await syncable.sync(ctx, null);
    expect(calMore.hasMore).toBe(true);
    expect(decodeOutlookSyncCursor(calMore.cursor ?? "")?.calendar?.draining).toBe(true);
  });

  test("a mail @removed id deletes the mail row only; the calendar row survives", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({
      ensureMicrosoftMcpRunning: async () => {},
      now: () => NOW,
      zone: "UTC",
    });
    route({
      mail: () => mailPage([{ id: "mail-1", subject: "x" }]),
      calendar: () => calPage([event("evt-1")]),
    });
    await syncable.sync(ctx, null);
    route({ mail: () => mailPage([{ id: "mail-1", "@removed": { reason: "deleted" } }]) });
    const second = await syncable.sync(
      ctx,
      encodeOutlookSyncCursor({
        v: 2,
        mail: { nextUrl: MAIL_DELTA },
        calendar: { nextUrl: CAL_DELTA, windowStart: 0, checkedAt: NOW },
      }),
    );
    expect(second.itemsDeleted).toBe(1);
    expect(
      (db.query("SELECT type FROM item ORDER BY id").all() as { type: string }[]).map(
        (r) => r.type,
      ),
    ).toEqual(["event"]);
  });

  test("a calendar failure leaves the mail rows and the mail cursor advance intact", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });
    route({
      mail: () => mailPage([{ id: "m1", subject: "kept" }]),
      calendar: () => new Response("boom", { status: 500 }),
    });
    const r = await syncable.sync(ctx, null);
    expect(r.itemsUpserted).toBe(1);
    expect(decodeOutlookSyncCursor(r.cursor ?? "")?.mail.nextUrl).toBe(MAIL_DELTA);
    expect(decodeOutlookSyncCursor(r.cursor ?? "")?.calendar).toBeUndefined();
    expect(db.query("SELECT COUNT(*) AS n FROM item WHERE type = 'email'").get()).toEqual({ n: 1 });
  });

  test("a mail error propagates exactly as before and the calendar is not asked", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const syncable = createOutlookSyncable({ ensureMicrosoftMcpRunning: async () => {} });
    const urls = route({ mail: () => new Response("no", { status: 500 }) });
    await expect(syncable.sync(ctx, null)).rejects.toThrow("Outlook sync failed: 500");
    expect(urls.filter((u) => u.includes("calendarView"))).toHaveLength(0);
  });

  test("unresolved calendar zones reach the run log line", async () => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft", "outlook");
    const lines: Array<Record<string, unknown>> = [];
    const logged: typeof ctx = {
      ...ctx,
      logger: {
        ...ctx.logger,
        info: (o: Record<string, unknown>) => {
          lines.push(o);
        },
      } as unknown as typeof ctx.logger,
    };
    const syncable = createOutlookSyncable({
      ensureMicrosoftMcpRunning: async () => {},
      now: () => NOW,
      zone: "UTC",
    });
    route({
      calendar: () =>
        calPage([
          {
            id: "w1",
            start: { dateTime: "2026-11-11T13:00:00.0000000", timeZone: "Pacific Standard Time" },
            end: { dateTime: "2026-11-11T14:00:00.0000000", timeZone: "Pacific Standard Time" },
          },
        ]),
    });
    await syncable.sync(logged, null);
    expect(lines.some((l) => l["calendar_unresolved"] === 1)).toBe(true);
  });
});
