import { describe, expect, test } from "bun:test";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import {
  alarm,
  CloudwatchWorld,
  CURSOR_PREFIX,
  cursorOf,
  DAY,
  DENIED,
  FAILED,
  HOUR,
  looking,
  seen,
} from "./testing/cloudwatch-world.ts";
import { t } from "./testing/prometheus-world.ts";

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

  test("a long name is kept whole, as AWS allows it", async () => {
    const w = await looking();
    const names = ["a", "b"].map((end) => `${"x".repeat(254)}${end}`);
    w.alarms = names.map((name) => alarm([[-1, true]], { name }));
    await w.run(0);
    expect(seen(w).map(([name]) => name)).toEqual(names);
  });

  test("asleep for longer than seven days: one that fired all the time until then is one", async () => {
    const w = await looking();
    w.alarms = [
      alarm([
        [-1, true],
        [6 * DAY, false],
      ]),
    ];
    await w.run(0);
    await w.run(9 * DAY);
    expect(seen(w)).toEqual([["checkout-5xx", "closed", -1, false]]);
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
  const byName = (w: CloudwatchWorld) =>
    Object.fromEntries(w.alerts().map((a) => [a.meta["alert_name"], a.meta["muted"]]));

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
    expect(byName(w)).toEqual({ "a-off": "yes", "b-held": "yes", heard: "no", ruled: "yes" });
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
    expect(muted(w)).toEqual(["yes", "unknown"]);
  });

  test.each([
    ["a rule names it", { rules: { night: ["checkout-5xx"] }, over: {} }],
    ["another alarm holds it back", { rules: {}, over: { suppressed: true } }],
  ])("%s: it stays muted when it ends", async (_why, { rules, over }) => {
    const w = await looking();
    w.rules = rules;
    w.alarms = [alarm([[-1, true]], over)];
    await w.run(0);
    w.alarms = [
      alarm([
        [-1, true],
        [3, false],
      ]),
    ];
    const seenMuted: unknown[] = [];
    for (const minute of [4, 6, 20]) {
      await w.run(minute);
      seenMuted.push(...muted(w));
    }
    expect(seenMuted).toEqual(["yes", "yes", "yes"]);
    expect(w.alerts()[0]?.meta["status"]).toBe("closed");
  });

  test("the same trouble in look after look is one line in the log, and a new line when it is back", async () => {
    const w = await looking();
    w.alarms = [alarm([[-1, true]])];
    const broken = (c: string) => (c === "list-alarm-mute-rules" ? FAILED : undefined);
    w.override = broken;
    for (const minute of [0, 2, 4]) await w.run(minute);
    expect(w.warned).toHaveLength(1);
    w.override = () => undefined;
    await w.run(6);
    w.override = broken;
    await w.run(8);
    expect(w.warned).toHaveLength(2);
  });

  test("a rule that names one that is over by now says nothing about the time it fired", async () => {
    const w = await looking();
    w.rules = { later: ["b-over"] };
    w.alarms = [
      alarm([[1, true]], { name: "a-on" }),
      alarm(
        [
          [1, true],
          [2, false],
        ],
        { name: "b-over" },
      ),
    ];
    await w.run(3);
    expect(byName(w)).toEqual({ "a-on": "no", "b-over": "unknown" });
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
        { name: `a${String(i)}`, actions: false },
      ),
    );
    await w.run(3);
    const names = w.asked
      .map((a) => a[a.indexOf("--cli-input-json") + 1] ?? "")
      .filter((text) => text.startsWith("{"))
      .map((text) => (JSON.parse(text) as { AlarmNames: string[] }).AlarmNames);
    expect(names.map((n) => n.length)).toEqual([50, 50, 50, 50]);
    expect(new Set(names.flat()).size).toBe(200);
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
    w.cursor = encodeNimbusJsonCursor(CURSOR_PREFIX, { pass: 1 });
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
