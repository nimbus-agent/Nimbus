import { describe, expect, test } from "bun:test";
import { SyncRequestFailedError } from "../sync/types.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { type AlarmFixture, CloudwatchWorld } from "./testing/cloudwatch-world.ts";
import { t } from "./testing/prometheus-world.ts";

const PREFIX = "nimbus-cw1:";
const HOUR = 60;
const DAY = 24 * HOUR;
const FAILED = { ok: false, text: "", stderr: "" };
const DENIED = {
  ok: false,
  text: "",
  stderr:
    "An error occurred (AccessDenied) when calling the X operation: User: arn:aws:iam::123456789012:user/me",
};

const alarm = (
  changes: AlarmFixture["changes"],
  over: Partial<AlarmFixture> = {},
): AlarmFixture => ({ name: "checkout-5xx", changes, ...over });
async function looking(): Promise<CloudwatchWorld> {
  const w = new CloudwatchWorld();
  await w.run(-2);
  w.commands();
  return w;
}
const cursorOf = (text: string | null) => decodeNimbusJsonCursorObject(text, PREFIX) ?? {};
const seen = (w: CloudwatchWorld) =>
  w
    .alerts()
    .map((a) => [
      a.meta["alert_name"],
      a.meta["status"],
      (Number(a.meta["opened_at_ms"]) - t(0)) / 60_000,
      a.meta["baseline"],
    ]);
/** The run fails; what it keeps for the next one becomes the cursor, as the scheduler does it. */
async function failing(w: CloudwatchWorld, minute: number): Promise<string> {
  const err = await w.run(minute).then(
    () => new Error("it did not fail"),
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(SyncRequestFailedError);
  w.cursor = (err as SyncRequestFailedError).resumeCursor ?? w.cursor;
  return (err as Error).message;
}

describe("an alarm that goes off", () => {
  test("is stored with its beginning, without a service or a severity", async () => {
    const w = await looking();
    w.alarms = [alarm([[-1, true]], { description: "Too many errors" })];
    expect((await w.run(0)).itemsUpserted).toBe(1);
    const [stored] = w.alerts();
    expect(stored?.meta).toMatchObject({
      status: "open",
      alert_name: "checkout-5xx",
      alert_service: "",
      environment: "",
      severity: "",
      opened_at_ms: t(-1),
      opened_exact: true,
      muted: "no",
      baseline: false,
    });
  });

  test("is one item while it fires, and closes with the time it ended", async () => {
    const w = await looking();
    w.alarms = [
      alarm([
        [-1, true],
        [5, false],
      ]),
    ];
    for (const minute of [0, 2, 4, 6, 8]) await w.run(minute);
    expect(seen(w)).toEqual([["checkout-5xx", "open", -1, false]]);
    await w.run(16);
    expect(w.alerts()[0]?.meta).toMatchObject({ status: "closed", closed_at_ms: t(5) });
  });

  test("and stops between two looks is not missed", async () => {
    const w = await looking();
    await w.run(0);
    w.alarms = [
      alarm([
        [0.5, true],
        [1.5, false],
      ]),
    ];
    await w.run(2);
    expect(seen(w)).toEqual([["checkout-5xx", "open", 0.5, false]]);
  });

  test("a weekend asleep: each time is there with its own hours", async () => {
    const w = await looking();
    w.alarms = [
      alarm([
        [-1, true],
        [HOUR, false],
        [30 * HOUR, true],
      ]),
    ];
    await w.run(0);
    await w.run(2.5 * DAY);
    expect(seen(w)).toEqual([
      ["checkout-5xx", "closed", -1, false],
      ["checkout-5xx", "open", 30 * HOUR, false],
    ]);
  });

  test("asleep for longer than seven days: the last seven are read", async () => {
    const w = await looking();
    w.alarms = [
      alarm([
        [10, true],
        [20, false],
        [5 * DAY, true],
        [5 * DAY + 20, false],
      ]),
    ];
    await w.run(9 * DAY);
    expect(seen(w)).toEqual([["checkout-5xx", "closed", 5 * DAY, false]]);
  });
});

describe("whether it is muted", () => {
  const muted = (w: CloudwatchWorld) => w.alerts().map((a) => a.meta["muted"]);

  test("its actions are off, another alarm holds them back, or a rule names it", async () => {
    const w = await looking();
    w.rules = { night: ["ruled"], other: ["else"] };
    w.alarms = [
      alarm([[-1, true]], { name: "a-off", actions: false }),
      alarm([[-1, true]], { name: "b-held", suppressed: true, composite: true }),
      alarm([[-1, true]], { name: "heard" }),
      alarm([[-1, true]], { name: "ruled" }),
    ];
    await w.run(0);
    const byName = Object.fromEntries(
      w.alerts().map((a) => [a.meta["alert_name"], a.meta["muted"]]),
    );
    expect(byName).toEqual({ "a-off": "yes", "b-held": "yes", heard: "no", ruled: "yes" });
  });

  test("the rules cannot be read: unknown, and what was known stays", async () => {
    const w = await looking();
    w.rules = { night: ["checkout-5xx"] };
    w.alarms = [alarm([[-1, true]])];
    w.override = (c) => (c === "list-alarm-mute-rules" ? FAILED : undefined);
    await w.run(0);
    expect(muted(w)).toEqual(["unknown"]);
    w.override = () => undefined;
    await w.run(2);
    expect(muted(w)).toEqual(["yes"]);
    w.override = (c) => (c === "list-alarm-mute-rules" ? FAILED : undefined);
    await w.run(4);
    expect(muted(w)).toEqual(["yes"]);
  });

  test("one that is over by now is looked up by its name", async () => {
    const w = await looking();
    const times = [
      [1, true],
      [2, false],
    ] as const;
    w.alarms = [
      alarm(times, { name: "a-off", actions: false, description: "Known" }),
      alarm(times, { name: "b-on" }),
    ];
    await w.run(3);
    expect(muted(w)).toEqual(["yes", "no"]);
  });

  test("a deleted one, and a lookup that fails: unknown, and the run goes on", async () => {
    const w = await looking();
    w.alarms = [
      alarm([
        [1, true],
        [2, false],
      ]),
    ];
    w.override = (c, args) =>
      c === "describe-alarms" && args.includes("--cli-input-json") ? DENIED : undefined;
    await w.run(3);
    expect(muted(w)).toEqual(["unknown"]);
    expect(w.warned).toHaveLength(1);
    expect(JSON.stringify(w.warned)).not.toContain("123456789012");
  });

  test("at most 200 are looked up, 50 at a time", async () => {
    const w = await looking();
    w.alarms = Array.from({ length: 201 }, (_, i) =>
      alarm(
        [
          [1, true],
          [2, false],
        ],
        { name: `a${String(i)}` },
      ),
    );
    await w.run(3);
    expect(w.commands().filter((c) => c === "describe-alarms")).toHaveLength(5);
    expect(muted(w).filter((m) => m === "unknown")).toHaveLength(1);
  });
});

describe("the first read", () => {
  const all = [
    alarm([[-10, true]], { name: "a-new" }),
    alarm([[-3 * DAY, true]], { name: "b-old" }),
    alarm(
      [
        [-300, true],
        [-200, false],
      ],
      { name: "c-over" },
    ),
    alarm(
      [
        [-3 * DAY, true],
        [-300, false],
        [-20, true],
      ],
      { name: "d-twice" },
    ),
  ];

  test("reads a day, and leaves out what is over, old, or of unknown age", async () => {
    const w = new CloudwatchWorld();
    w.cursor = encodeNimbusJsonCursor(PREFIX, { pass: 1 });
    w.alarms = all;
    await w.run(0);
    expect(seen(w).sort()).toEqual([
      ["a-new", "open", -10, false],
      ["b-old", "open", -3 * DAY, true],
      ["c-over", "closed", -300, true],
      ["d-twice", "closed", -DAY, true],
      ["d-twice", "open", -20, false],
    ]);
  });

  test("the history fails at first: what was over before is never read as new", async () => {
    const w = new CloudwatchWorld();
    w.alarms = all;
    w.override = (c) => (c === "describe-alarm-history" ? DENIED : undefined);
    await w.run(0);
    expect(cursorOf(w.cursor)).toMatchObject({ alerts: 1, historyFromMs: t(0) });
    w.override = () => undefined;
    await w.run(2);
    expect(w.alerts().map((a) => a.meta["alert_name"])).not.toContain("c-over");
  });
});

describe("a part that fails", () => {
  test("the alarms: nothing closes, the log groups are read, the next run asks again", async () => {
    const w = await looking();
    w.alarms = [alarm([[-1, true]])];
    await w.run(0);
    const before = w.alerts();
    w.groups = ["g1"];
    w.override = (c) => (c === "describe-alarms" ? DENIED : undefined);
    expect(await failing(w, 30)).toBe("aws cloudwatch describe-alarms: AWS error AccessDenied");
    expect(w.alerts()).toEqual(before);
    expect(w.logGroups()).toBe(1);
    w.commands();
    expect(await failing(w, 32)).toContain("AccessDenied");
    expect(w.commands()).toEqual(["describe-alarms"]);
    w.override = () => undefined;
    await w.run(34);
    expect(seen(w)).toEqual([["checkout-5xx", "open", -1, false]]);
  });

  test.each([
    ["<html>", "the answer was not JSON"],
    ["[]", "the answer had an unexpected shape"],
  ])("the alarms answer %s", async (text, message) => {
    const w = await looking();
    w.override = (c) => (c === "describe-alarms" ? { ok: true, text } : undefined);
    expect(await failing(w, 0)).toBe(`aws cloudwatch describe-alarms: ${message}`);
  });

  test("the history: what fires is stored, and the next run reads from the same moment", async () => {
    const w = await looking();
    await w.run(0);
    const from = cursorOf(w.cursor)["historyFromMs"];
    expect(from).toBe(t(-5));
    w.alarms = [
      alarm([
        [3, true],
        [4, false],
      ]),
      alarm([[3, true]], { name: "still" }),
    ];
    for (const text of ["", "<html>"]) {
      w.override = (c) => (c === "describe-alarm-history" ? { ok: text !== "", text } : undefined);
      await w.run(6);
      expect(cursorOf(w.cursor)["historyFromMs"]).toBe(from);
    }
    expect(seen(w)).toEqual([["still", "open", 3, false]]);
    w.override = () => undefined;
    await w.run(8);
    expect(seen(w).sort()).toEqual([
      ["checkout-5xx", "open", 3, false],
      ["still", "open", 3, false],
    ]);
  });

  test("a history that is cut begins at its oldest entry", async () => {
    const w = await looking();
    w.alarms = [
      alarm([
        [-1, true],
        [HOUR, false],
      ]),
    ];
    await w.run(0);
    w.override = (c) =>
      c === "describe-alarm-history"
        ? {
            ok: true,
            text: JSON.stringify({
              AlarmHistoryItems: [
                {
                  AlarmName: "checkout-5xx",
                  Timestamp: new Date(t(HOUR)).toISOString(),
                  HistorySummary: "Alarm updated from ALARM to OK",
                },
              ],
              NextToken: "more",
            }),
          }
        : undefined;
    const result = await w.run(2 * HOUR);
    expect(result.truncated).toBe("alarm history cap");
    expect(w.warned).toHaveLength(1);
    expect(w.alerts()).toHaveLength(1);
    expect(w.alerts()[0]?.meta).toMatchObject({
      status: "closed",
      opened_at_ms: t(-1),
      closed_at_ms: t(HOUR),
    });
  });

  test("the log groups: the alarms' progress is kept, and a new round begins", async () => {
    const w = new CloudwatchWorld();
    w.groups = Array.from({ length: 120 }, (_, i) => `g${String(i)}`);
    await w.run(0);
    w.alarms = [alarm([[1, true]])];
    w.override = (c) => (c === "describe-log-groups" ? FAILED : undefined);
    expect(await failing(w, 2)).toBe("aws logs describe-log-groups: the aws command failed");
    expect(seen(w)).toEqual([["checkout-5xx", "open", 1, false]]);
    expect(cursorOf(w.cursor)).toEqual({ pass: 1, alerts: 1, historyFromMs: t(-3) });
    w.override = () => undefined;
    w.commands();
    await w.run(4);
    expect(w.asked.find((a) => a[1] === "describe-log-groups")).not.toContain("--next-token");
  });
});

describe("the log groups", () => {
  const groups = (n: number) => Array.from({ length: n }, (_, i) => `g${String(i)}`);
  const pages = (w: CloudwatchWorld) =>
    w.commands().filter((c) => c === "describe-log-groups").length;

  test("one page per run, the next round ten minutes after the last one began", async () => {
    const w = new CloudwatchWorld();
    w.groups = groups(120);
    const stored: number[] = [];
    const asked: number[] = [];
    for (const minute of [0, 2, 4, 6, 8, 10, 12]) {
      await w.run(minute);
      stored.push(w.logGroups());
      asked.push(pages(w));
    }
    expect(stored.slice(0, 4)).toEqual([50, 100, 120, 120]);
    expect(asked).toEqual([1, 1, 1, 0, 0, 1, 1]);
  });

  test("at most 500 in one round", async () => {
    const w = new CloudwatchWorld();
    w.groups = groups(700);
    for (let i = 0; i < 10; i++) await w.run(i / 2);
    expect(w.logGroups()).toBe(500);
    w.commands();
    await w.run(6);
    expect(pages(w)).toBe(0);
  });

  test("a clock that was set back does not stop them", async () => {
    const w = new CloudwatchWorld();
    w.groups = groups(1);
    await w.run(500);
    w.commands();
    await w.run(0);
    expect(pages(w)).toBe(1);
  });
});

describe("the commands", () => {
  const LIMITS = ["--cli-connect-timeout", "10", "--cli-read-timeout", "30"];
  const TYPES = ["--alarm-types", "MetricAlarm", "CompositeAlarm"];

  test("are these, and no more while nothing goes on", async () => {
    const w = new CloudwatchWorld();
    await w.run(0);
    expect(w.asked).toEqual([
      ["cloudwatch", "describe-alarms", "--state-value", "ALARM", ...TYPES, ...LIMITS],
      [
        "cloudwatch",
        "describe-alarm-history",
        "--history-item-type",
        "StateUpdate",
        ...TYPES,
        "--start-date",
        new Date(t(-DAY)).toISOString(),
        "--max-items",
        "1000",
        ...LIMITS,
      ],
      ["logs", "describe-log-groups", "--limit", "50", ...LIMITS],
    ]);
  });

  test("a name from the account never becomes an argument of its own", async () => {
    const w = await looking();
    const names = ["--endpoint-url=http://x", "file://C:/x", 'a "b" \\'];
    w.alarms = names.map((name) =>
      alarm(
        [
          [1, true],
          [2, false],
        ],
        { name },
      ),
    );
    w.rules = { "--debug": [] };
    await w.run(3);
    w.alarms = [alarm([[4, true]])];
    await w.run(5);
    const own = w.asked.flat().filter((a) => !a.startsWith("{"));
    for (const text of [...names, "--debug"]) expect(own).not.toContain(text);
    const lookup = w.asked.find(
      (a) => a[1] === "describe-alarms" && a.includes("--cli-input-json"),
    );
    expect(JSON.parse(lookup?.[3] ?? "")).toEqual({
      AlarmNames: [...names].reverse(),
      AlarmTypes: ["MetricAlarm", "CompositeAlarm"],
    });
  });
});
