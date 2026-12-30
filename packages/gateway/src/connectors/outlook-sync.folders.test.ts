import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SyncContext, SyncResult } from "../sync/types.ts";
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
import type { FetchInput } from "./testing/outlook-sync.test-helpers.ts";

const NOW = Date.UTC(2026, 11, 30, 12);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BASE = "https://graph.microsoft.com/v1.0/me";

type Stream = "inbox" | "sentitems" | "archive" | "calendar" | "me";
type Answer = { value?: unknown[]; next?: string; status?: number; json?: unknown };

const streamOf = (url: string): Stream => {
  if (url.includes("/me?")) return "me";
  if (url.includes("/calendarView/")) return "calendar";
  return (/mailFolders\/(\w+)\//.exec(url)?.[1] ?? "inbox") as Stream;
};

describe("Outlook: the folders beside the inbox", () => {
  registerGlobalFetchRestore(afterEach);
  let db: Awaited<ReturnType<typeof createOAuthConnectorTestSetup>>["db"];
  let ctx: SyncContext;
  let asked: string[];
  let answers: Partial<Record<Stream, Answer>>;
  let own: string[];
  let now: number;

  beforeEach(async () => {
    const setup = await createOAuthConnectorTestSetup("microsoft", "outlook");
    db = setup.db;
    own = [];
    ctx = {
      ...setup.ctx,
      recordOwnAddress: (address) => {
        own.push(address);
        return true;
      },
    };
    asked = [];
    answers = {};
    now = NOW;
    globalThis.fetch = (async (input: FetchInput) => {
      const url = requestUrlString(input);
      const stream = streamOf(url);
      asked.push(url);
      const a = answers[stream] ?? {};
      if (a.status !== undefined) return new Response("{}", { status: a.status });
      const place = `${BASE}/mailFolders/${stream}/messages/delta`;
      const links =
        a.next === undefined
          ? { "@odata.deltaLink": `${place}?$deltatoken=end` }
          : { "@odata.nextLink": `${place}?$skiptoken=${a.next}` };
      return Response.json(a.json ?? { value: a.value ?? [], ...links });
    }) as typeof fetch;
  });

  const sync = (cursor: string | null): Promise<SyncResult> =>
    createOutlookSyncable({
      ensureMicrosoftMcpRunning: async () => {},
      now: () => now,
      zone: "UTC",
    }).sync(ctx, cursor);
  const requests = (stream: Stream): string[] => asked.filter((url) => streamOf(url) === stream);
  const halves = (r: SyncResult) => decodeOutlookSyncCursor(r.cursor ?? "");
  const rows = (): Record<string, Record<string, unknown>> =>
    Object.fromEntries(
      (
        db
          .query("SELECT external_id, metadata FROM item WHERE type = 'email' ORDER BY external_id")
          .all() as { external_id: string; metadata: string }[]
      ).map((r) => [r.external_id, JSON.parse(r.metadata) as Record<string, unknown>]),
    );

  test("a cursor from before keeps the inbox and the calendar, and starts Sent and Archive", async () => {
    const inbox = `${BASE}/mailFolders/inbox/messages/delta?$deltatoken=old`;
    const calendar = {
      nextUrl: `${BASE}/calendarView/delta?t=1`,
      windowStart: NOW,
      checkedAt: NOW,
    };
    const r = await sync(encodeOutlookSyncCursor({ v: 2, mail: { nextUrl: inbox }, calendar }));
    expect(requests("inbox")).toEqual([inbox]);
    expect(requests("calendar")).toEqual([]);
    expect(halves(r)?.calendar).toEqual(calendar);
    for (const stream of ["sentitems", "archive"] as const) {
      expect(requests(stream)).toHaveLength(1);
      expect(requests(stream)[0]).toContain("$top=50");
      expect(requests(stream)[0]).toContain(",toRecipients");
    }
    expect(halves(r)?.sent?.nextUrl).toContain("/sentitems/messages/delta?$deltatoken=end");
    expect(r.hasMore).toBe(false);
    expect(r.truncated).toBeUndefined();
  });

  test("a row says its folder and who it went to; one from the inbox says neither", async () => {
    const to = (name: string | undefined, address: unknown) => ({
      emailAddress: { name, address },
    });
    answers = {
      inbox: { value: [{ id: "i", subject: "in", toRecipients: [to("Me", "me@x.example")] }] },
      sentitems: {
        value: [
          {
            id: "s",
            subject: "out",
            toRecipients: [
              to("Dana Levi", "dana@x.example"),
              to("", "kim@x.example"),
              to("lee@x.example", "lee@x.example"),
              to("No address", 5),
              "junk",
            ],
          },
          {
            id: "s-many",
            toRecipients: Array.from({ length: 60 }, (_, i) => to("", `p${i}@x.example`)),
          },
          { id: "s-none", toRecipients: "junk" },
        ],
      },
      archive: { value: [{ id: "a", subject: "old" }] },
    };
    expect((await sync(null)).itemsUpserted).toBe(5);
    const got = rows();
    expect(got["i"]).not.toHaveProperty("folder");
    expect(got["i"]).not.toHaveProperty("to");
    expect(got["s"]).toMatchObject({
      folder: "sent",
      to: "Dana Levi <dana@x.example>, kim@x.example, lee@x.example",
    });
    expect(String(got["s-many"]?.["to"]).split(", ")).toHaveLength(50);
    expect(got["s-none"]).not.toHaveProperty("to");
    expect(got["a"]).toMatchObject({ folder: "archive" });
  });

  test("a mail moved from the inbox to Archive is there once", async () => {
    answers = { inbox: { value: [{ id: "old-id", subject: "Plan" }] } };
    const first = await sync(null);
    now += 5 * MINUTE;
    answers = {
      inbox: { value: [{ id: "old-id", "@removed": { reason: "deleted" } }] },
      archive: { value: [{ id: "new-id", subject: "Plan" }] },
    };
    await sync(first.cursor);
    expect(Object.keys(rows())).toEqual(["new-id"]);
  });

  test("a settled folder waits 4 minutes, one with more pages does not", async () => {
    answers = { sentitems: { next: "p2" } };
    const first = await sync(null);
    expect(first.hasMore).toBe(true);
    asked = [];
    answers = {};
    now += 1000;
    const second = await sync(first.cursor);
    expect(requests("sentitems")).toEqual([
      `${BASE}/mailFolders/sentitems/messages/delta?$skiptoken=p2`,
    ]);
    expect(requests("archive")).toEqual([]);
    expect(second.hasMore).toBe(false);
    asked = [];
    now += 4 * MINUTE;
    await sync(second.cursor);
    expect(requests("sentitems")).toHaveLength(1);
    expect(requests("archive")).toHaveLength(1);
  });

  test.each([429, 500, 403])(
    "%d in Sent costs the inbox nothing and is not asked again at once",
    async (status) => {
      answers = { sentitems: { next: "p2" } };
      const first = await sync(null);
      answers = { inbox: { value: [{ id: "i" }] }, sentitems: { status } };
      const failed = await sync(first.cursor);
      expect(Object.keys(rows())).toEqual(["i"]);
      expect(failed.hasMore).toBe(false);
      expect(failed.truncated).toBe("Outlook: could not read Sent");
      expect(halves(failed)?.sent).toMatchObject({
        nextUrl: `${BASE}/mailFolders/sentitems/messages/delta?$skiptoken=p2`,
        draining: true,
      });
      asked = [];
      answers = {};
      now += MINUTE;
      await sync(failed.cursor);
      expect(requests("sentitems")).toEqual([]);
      now += 4 * MINUTE;
      await sync(failed.cursor);
      expect(requests("sentitems")).toEqual([
        `${BASE}/mailFolders/sentitems/messages/delta?$skiptoken=p2`,
      ]);
    },
  );

  test("both folders failing are both named", async () => {
    answers = { sentitems: { status: 500 }, archive: { status: 500 } };
    expect((await sync(null)).truncated).toBe("Outlook: could not read Sent and Archive");
  });

  test("a mailbox without an archive folder is no failure, and is asked again a day later", async () => {
    answers = { archive: { status: 404 } };
    const r = await sync(null);
    expect(r.truncated).toBeUndefined();
    expect(halves(r)?.archive).toEqual({ nextUrl: null, retryAt: NOW + 24 * HOUR });
    asked = [];
    now += 23 * HOUR;
    await sync(r.cursor);
    expect(requests("archive")).toEqual([]);
  });

  test("an expired link starts its folder again; a first request refused with 410 is an error", async () => {
    const first = await sync(null);
    now += 5 * MINUTE;
    answers = { inbox: { status: 410 }, archive: { status: 410 } };
    const expired = await sync(first.cursor);
    expect(halves(expired)?.mail.nextUrl).toBeNull();
    expect(halves(expired)?.archive?.nextUrl).toBeNull();
    expect(expired.truncated).toBeUndefined();
    asked = [];
    now += 5 * MINUTE;
    answers = { archive: { status: 410 } };
    const again = await sync(expired.cursor);
    expect(requests("inbox")[0]).toContain("$select=");
    expect(again.truncated).toBe("Outlook: could not read Archive");
    answers = { inbox: { status: 410 } };
    await expect(sync(null)).rejects.toThrow("410");
  });

  test("a malformed half starts its own stream again and keeps the rest", () => {
    const raw = {
      v: 2,
      mail: { nextUrl: "x" },
      sent: { nextUrl: 5 },
      archive: "junk",
      me: { a: 1 },
    };
    const cursor = `nimbus-outl4:${Buffer.from(JSON.stringify(raw)).toString("base64url")}`;
    expect(decodeOutlookSyncCursor(cursor)).toEqual({ v: 2, mail: { nextUrl: "x" } });
  });

  test("the owner's addresses are recorded once, both of them", async () => {
    answers = {
      me: { json: { mail: "dana@x.example", userPrincipalName: "dana@x.onmicrosoft.com" } },
    };
    const r = await sync(null);
    expect(own).toEqual(["dana@x.example", "dana@x.onmicrosoft.com"]);
    asked = [];
    now += 48 * HOUR;
    await sync(r.cursor);
    expect(requests("me")).toEqual([]);
  });

  test.each([
    [500, 5 * MINUTE],
    [403, 25 * HOUR],
  ])("%d for the address fails nothing and is asked again", async (status, later) => {
    answers = { me: { status } };
    const r = await sync(null);
    expect(r.truncated).toBeUndefined();
    asked = [];
    now += MINUTE;
    await sync(r.cursor);
    expect(requests("me")).toEqual([]);
    now = NOW + later;
    answers = { me: { json: { mail: null, userPrincipalName: "dana@x.example" } } };
    await sync(r.cursor);
    expect(own).toEqual(["dana@x.example"]);
  });
});
