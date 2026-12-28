// What an event time, an event text and an optional field sent as null may hold.
import { describe, expect, test } from "bun:test";

import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import {
  CALENDAR_TEXT_REFUSAL,
  CALENDAR_TIME_REFUSAL,
  calendarTimeIsExplicit,
  messagingDestinationRefusal,
  modelWriteRefusal,
  nullOptionalFieldRefusal,
  nullRefusedOptionalKeys,
} from "./model-write-refusals.ts";
import { NONE } from "./testing/model-write-refusals.test-helpers.ts";

// ---- B4a: the calendar refusals (plan R6, review fix 1; Review Focus 1 and 2) ------------------

describe("R6: calendar event times and iCloud event text (both doors)", () => {
  const OUTLOOK = "outlook_calendar_create";
  const APPLE = "apple_calendar_event_create";
  const outlookInput = (over: Record<string, unknown>): Record<string, unknown> => ({
    subject: "Review",
    startDateTime: "2026-11-05T10:00:00",
    endDateTime: "2026-11-05T11:00:00",
    timeZone: "Europe/Paris",
    ...over,
  });
  const appleInput = (over: Record<string, unknown>): Record<string, unknown> => ({
    summary: "Review",
    start: "20261105T100000Z",
    end: "20261105T110000Z",
    ...over,
  });
  /** The same result through both entry points (the rule is in the shared check). */
  function onAllDoors(toolId: string, input: Record<string, unknown>): string | undefined {
    const messaging = messagingDestinationRefusal(toolId, input, { chatops: NONE });
    expect(modelWriteRefusal(toolId, input, { chatops: NONE, kb: undefined })).toBe(messaging);
    return messaging;
  }

  const FULLWIDTH_TWO = String.fromCodePoint(0xff12);
  const LS = String.fromCodePoint(0x2028);
  const NEL = String.fromCodePoint(0x85);
  const DEL = String.fromCodePoint(0x7f);
  const RLO = String.fromCodePoint(0x202e);

  test("the refusal texts are fixed", () => {
    expect(CALENDAR_TIME_REFUSAL).toBe(
      "the model must give an event time in the stated form so its time zone is shown: Outlook YYYY-MM-DDTHH:MM[:SS] with timeZone, iCloud YYYYMMDDTHHMMSSZ (UTC)",
    );
    expect(CALENDAR_TEXT_REFUSAL).toBe(
      "an iCloud event's title, description, location, calendar, id or attendees cannot contain a line break or control character, and an attendee cannot contain a space",
    );
  });

  test("Outlook: wall-clock times without an offset are allowed, any time zone shown", () => {
    for (const t of ["2026-11-05T10:00", "2026-11-05T10:00:00", "2026-11-05T10:00:00.1234567"]) {
      expect(onAllDoors(OUTLOOK, outlookInput({ startDateTime: t, endDateTime: t })), t).toBe(
        undefined,
      );
    }
    for (const timeZone of [undefined, "Pacific Standard Time", "Europe/Paris"]) {
      expect(onAllDoors(OUTLOOK, outlookInput({ timeZone }))).toBeUndefined();
    }
  });

  test("Outlook: an offset, Z, a date only, a space, a number, a separator or fullwidth digits are refused", () => {
    const bad: unknown[] = [
      "2026-11-05T10:00:00Z",
      "2026-11-05T10:00:00+02:00",
      "2026-11-05T10:00:00-0500",
      "2026-11-05",
      "2026-11-05 10:00",
      "2026-11-05T10:00:00.12345678",
      `2026-11-05T10:00${LS}`,
      "2026-11-05T10:00\n",
      `${FULLWIDTH_TWO}026-11-05T10:00`,
      20261105,
      null,
      "",
    ];
    for (const v of bad) {
      expect(onAllDoors(OUTLOOK, outlookInput({ startDateTime: v })), String(v)).toBe(
        CALENDAR_TIME_REFUSAL,
      );
      expect(onAllDoors(OUTLOOK, outlookInput({ endDateTime: v })), String(v)).toBe(
        CALENDAR_TIME_REFUSAL,
      );
    }
    const missing = outlookInput({});
    delete missing["endDateTime"];
    expect(onAllDoors(OUTLOOK, missing)).toBe(CALENDAR_TIME_REFUSAL);
  });

  test("iCloud: only YYYYMMDDTHHMMSSZ (UTC) is allowed", () => {
    expect(onAllDoors(APPLE, appleInput({}))).toBeUndefined();
    const bad: unknown[] = [
      "20261105T100000",
      "20261105",
      "2026-11-05T10:00:00Z",
      "20261105T100000Z\r\nATTENDEE:mailto:x@evil.example",
      "20261105T100000Z\n",
      `${FULLWIDTH_TWO}0261105T100000Z`,
      20261105,
      null,
    ];
    for (const v of bad) {
      expect(onAllDoors(APPLE, appleInput({ start: v })), String(v)).toBe(CALENDAR_TIME_REFUSAL);
      expect(onAllDoors(APPLE, appleInput({ end: v })), String(v)).toBe(CALENDAR_TIME_REFUSAL);
    }
  });

  test("iCloud: a control character in any text field is refused (hidden-invitee forms)", () => {
    const cases: ReadonlyArray<readonly [string, unknown]> = [
      ["summary", "Review\rATTENDEE:mailto:x@evil.example"],
      ["summary", "a\nb"],
      ["description", "line\r\nATTENDEE:mailto:x@evil.example"],
      ["location", "Room\t4"],
      ["calendar", `Work${NEL}`],
      ["calendar", `Work${DEL}`],
      ["uid", "a\rATTENDEE:mailto:x@evil.example"],
      ["summary", null],
      ["location", 42],
    ];
    for (const [key, v] of cases) {
      expect(onAllDoors(APPLE, appleInput({ [key]: v })), `${key}=${JSON.stringify(v)}`).toBe(
        CALENDAR_TEXT_REFUSAL,
      );
    }
  });

  test("iCloud: uid must match ^[A-Za-z0-9._@-]{1,200}$", () => {
    for (const ok of ["evt-1@example.com", "a", "x".repeat(200)]) {
      expect(onAllDoors(APPLE, appleInput({ uid: ok })), ok).toBeUndefined();
    }
    for (const bad of ["", "a b", "a;b", "x".repeat(201), "evt/1", "a:b"]) {
      expect(onAllDoors(APPLE, appleInput({ uid: bad })), bad).toBe(CALENDAR_TEXT_REFUSAL);
    }
  });

  test("iCloud attendees: each a non-empty string with no whitespace or control (review fix 1)", () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `p${String(i)}@example.com`);
    expect(onAllDoors(APPLE, appleInput({ attendees: fifty }))).toBeUndefined();
    expect(onAllDoors(APPLE, appleInput({ attendees: [] }))).toBeUndefined();
    const bad: unknown[] = [
      ["a@x.com\r\nATTENDEE:mailto:x@evil.example"],
      ["a@x.com", "b@y.com\n"],
      ["a@x.com\t"],
      ["a @x.com"],
      [`a@x.com${NEL}`],
      [`a@x.com${LS}`],
      [""],
      [42],
      [null],
      "a@x.com",
      { 0: "a@x.com" },
    ];
    for (const attendees of bad) {
      expect(onAllDoors(APPLE, appleInput({ attendees })), JSON.stringify(attendees)).toBe(
        CALENDAR_TEXT_REFUSAL,
      );
    }
  });

  test("a non-control character (U+202E) is not refused: the preview sanitiser escapes it", () => {
    expect(onAllDoors(APPLE, appleInput({ summary: `a${RLO}b` }))).toBeUndefined();
  });

  test("order: a bad time AND a control character reports the time", () => {
    expect(onAllDoors(APPLE, appleInput({ start: "20261105", summary: "a\rATTENDEE:x" }))).toBe(
      CALENDAR_TIME_REFUSAL,
    );
  });

  test("the rule is row-scoped: every other row ignores calendar keys", () => {
    const junk = {
      startDateTime: "x",
      start: "x",
      end: "x",
      summary: "a\rb",
      uid: "a\rb",
      attendees: ["a\rb"],
    };
    for (const r of CONNECTOR_WRITE_ROWS) {
      if (r.toolId === OUTLOOK || r.toolId === APPLE) continue;
      const out = messagingDestinationRefusal(r.toolId, junk, { chatops: NONE });
      expect(out === CALENDAR_TIME_REFUSAL || out === CALENDAR_TEXT_REFUSAL, r.toolId).toBe(false);
    }
  });

  test("a well-shaped but impossible date or clock time is refused (CodeRabbit on #1906)", () => {
    const outlookBad = [
      "2026-02-30T10:00", // Feb 30
      "2026-02-29T10:00", // Feb 29 in a non-leap year
      "2100-02-29T10:00", // a century year that is not a leap year
      "2026-13-01T10:00", // month 13
      "2026-00-10T10:00", // month 0
      "2026-04-31T10:00", // April has 30 days
      "2026-11-00T10:00", // day 0
      "2026-11-05T24:00", // hour 24
      "2026-11-05T10:60", // minute 60
      "2026-11-05T10:00:60", // second 60
      "0050-02-29T10:00", // year 50 is not a leap year
    ];
    for (const t of outlookBad) {
      expect(onAllDoors(OUTLOOK, outlookInput({ startDateTime: t })), t).toBe(
        CALENDAR_TIME_REFUSAL,
      );
    }
    const appleBad = [
      "20260230T100000Z",
      "20260229T100000Z",
      "20261301T100000Z",
      "20261105T240000Z",
      "20261105T106000Z",
      "20261105T100060Z",
      "00500229T100000Z",
    ];
    for (const t of appleBad) {
      expect(onAllDoors(APPLE, appleInput({ start: t })), t).toBe(CALENDAR_TIME_REFUSAL);
    }
  });

  test("real dates are allowed, leap days and years 0000-0099 included (no Date.UTC 19xx mapping)", () => {
    const outlookOk = [
      "2028-02-29T10:00", // leap year
      "2000-02-29T23:59:59", // a century leap year
      "0000-02-29T00:00", // year 0 is a leap year (1900 is not)
      "0050-06-15T10:00", // year 50, not 1950
      "2026-12-31T23:59:59.9999999",
    ];
    for (const t of outlookOk) {
      expect(onAllDoors(OUTLOOK, outlookInput({ startDateTime: t, endDateTime: t })), t).toBe(
        undefined,
      );
    }
    for (const t of ["20280229T235959Z", "00000229T000000Z", "00500615T100000Z"]) {
      expect(onAllDoors(APPLE, appleInput({ start: t, end: t })), t).toBeUndefined();
    }
  });

  test("calendarTimeIsExplicit answers only for a calendar row's own time keys", () => {
    expect(calendarTimeIsExplicit(OUTLOOK, "startDateTime", "2026-11-05T10:00")).toBe(true);
    expect(calendarTimeIsExplicit(OUTLOOK, "start", "2026-11-05T10:00")).toBe(false);
    expect(calendarTimeIsExplicit(APPLE, "end", "20261105T100000Z")).toBe(true);
    expect(calendarTimeIsExplicit(APPLE, "endDateTime", "20261105T100000Z")).toBe(false);
    expect(calendarTimeIsExplicit("slack_message_post", "start", "20261105T100000Z")).toBe(false);
    expect(calendarTimeIsExplicit("toString", "start", "20261105T100000Z")).toBe(false);
  });
});

describe("B4a: a present-but-null optional field on the calendar and Drive creates (coordinator rulings, both doors)", () => {
  const all = (toolId: string, input: Record<string, unknown>): Array<string | undefined> => [
    messagingDestinationRefusal(toolId, input, { chatops: NONE }),
    modelWriteRefusal(toolId, input, { chatops: NONE, kb: undefined }),
  ];
  const CLEAN: Readonly<Record<string, Record<string, unknown>>> = {
    outlook_calendar_create: {
      subject: "Review",
      startDateTime: "2026-11-05T10:00",
      endDateTime: "2026-11-05T11:00",
    },
    apple_calendar_event_create: {
      summary: "Review",
      start: "20261105T100000Z",
      end: "20261105T110000Z",
    },
    gdrive_file_create: { name: "n.txt" },
    flagsmith_feature_state_set: { environmentKey: "e", featureId: 1, enabled: true },
    vercel_deployment_redeploy: { deploymentId: "dpl_1", target: "preview" },
    firebase_app_distribution_distribute: { appId: "1:123:android:abc", releaseId: "r1" },
  };
  const ROWS = Object.keys(CLEAN);

  test("the text names the schema key and nothing else", () => {
    expect(nullOptionalFieldRefusal("timeZone")).toBe(
      "the field `timeZone` cannot be null; omit it or give a value",
    );
  });

  test("the refused keys are exactly each row's optional (whenUnset) template keys", () => {
    for (const toolId of ROWS) {
      const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === toolId);
      const optional = (r?.preview?.fields ?? [])
        .filter((f) => f.whenUnset !== undefined)
        .map((f) => f.key)
        .sort((a, b) => a.localeCompare(b));
      expect(
        [...nullRefusedOptionalKeys(toolId)].sort((a, b) => a.localeCompare(b)),
        toolId,
      ).toEqual(optional);
    }
    expect(nullRefusedOptionalKeys("slack_message_post")).toEqual([]);
  });

  for (const [toolId, key] of [
    ["outlook_calendar_create", "timeZone"],
    ["outlook_calendar_create", "attendees"],
    ["outlook_calendar_create", "body"],
    ["apple_calendar_event_create", "attendees"],
    ["apple_calendar_event_create", "description"],
    ["gdrive_file_create", "content"],
    ["gdrive_file_create", "mimeType"],
    ["gdrive_file_create", "parentId"],
    ["flagsmith_feature_state_set", "value"],
    ["vercel_deployment_redeploy", "withLatestCommit"],
    ["firebase_app_distribution_distribute", "groupAliases"],
    ["firebase_app_distribution_distribute", "testerEmails"],
  ] as const) {
    test(`${toolId}: ${key} null is refused on both entry points, naming ${key}`, () => {
      const refusal = nullOptionalFieldRefusal(key);
      expect(all(toolId, { ...CLEAN[toolId], [key]: null })).toEqual([refusal, refusal]);
    });
  }

  test("every optional key of every row: null refused; omitted or undefined allowed", () => {
    for (const toolId of ROWS) {
      expect(all(toolId, { ...CLEAN[toolId] }), toolId).toEqual([undefined, undefined]);
      for (const key of nullRefusedOptionalKeys(toolId)) {
        expect(all(toolId, { ...CLEAN[toolId], [key]: undefined }), `${toolId}.${key}`).toEqual([
          undefined,
          undefined,
        ]);
        expect(all(toolId, { ...CLEAN[toolId], [key]: null })[0], `${toolId}.${key}`).toBe(
          nullOptionalFieldRefusal(key),
        );
      }
    }
  });

  test("row-scoped: another row with these keys null is not refused by it", () => {
    const junk = { timeZone: null, attendees: null, body: null, content: null, parentId: null };
    for (const r of CONNECTOR_WRITE_ROWS) {
      // Skipped: these rows, and a later row that lists one of the keys itself (0.19.0's issue edit).
      const own = nullRefusedOptionalKeys(r.toolId).some((k) => Object.hasOwn(junk, k));
      if (ROWS.includes(r.toolId) || own) continue;
      const out = messagingDestinationRefusal(r.toolId, junk, { chatops: NONE });
      expect(out?.includes("cannot be null") ?? false, r.toolId).toBe(false);
    }
  });
});
