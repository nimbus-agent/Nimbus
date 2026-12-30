import { describe, expect, test } from "bun:test";
import {
  type CloudwatchAlarm,
  firingAlarms,
  parseAlarms,
  parseStateChanges,
  type StateChange,
} from "./cloudwatch-alarms.ts";

const MIN = 60_000;
const T = Date.UTC(2026, 11, 29, 12);
const iso = (minute: number): string =>
  new Date(T + minute * MIN).toISOString().replace("Z", "000+00:00");

const rawAlarm = (over: Record<string, unknown> = {}) => ({
  AlarmName: "checkout-5xx",
  AlarmArn: "arn:aws:cloudwatch:us-east-1:123456789012:alarm:checkout-5xx",
  AlarmDescription: "Too many errors",
  ActionsEnabled: true,
  StateValue: "ALARM",
  StateUpdatedTimestamp: iso(-1),
  StateTransitionedTimestamp: iso(-30),
  ...over,
});
const rawChange = (minute: number, from: string, to: string, over = {}) => ({
  AlarmName: "checkout-5xx",
  AlarmType: "MetricAlarm",
  Timestamp: iso(minute),
  HistoryItemType: "StateUpdate",
  HistorySummary: `Alarm updated from ${from} to ${to}`,
  HistoryData: JSON.stringify({
    version: "1.0",
    oldState: { stateValue: from },
    newState: { stateValue: to, stateReason: "Threshold Crossed" },
  }),
  ...over,
});
const alarms = (...list: unknown[]) => parseAlarms(JSON.stringify({ MetricAlarms: list }));
const changes = (...list: unknown[]) =>
  parseStateChanges(JSON.stringify({ AlarmHistoryItems: list }));

describe("the alarms", () => {
  test("metric and composite ones, with what matters of them", () => {
    const text = JSON.stringify({
      MetricAlarms: [rawAlarm()],
      CompositeAlarms: [rawAlarm({ AlarmName: "all", ActionsSuppressedBy: "Alarm" })],
    });
    expect(parseAlarms(text)).toEqual([
      {
        name: "checkout-5xx",
        description: "Too many errors",
        sinceMs: T - 30 * MIN,
        tellsNobody: false,
      },
      { name: "all", description: "Too many errors", sinceMs: T - 30 * MIN, tellsNobody: true },
    ]);
    expect(alarms(rawAlarm({ ActionsEnabled: false }))?.[0]?.tellsNobody).toBe(true);
  });

  test("a time in seconds, with another offset, or none", () => {
    const since = (StateTransitionedTimestamp: unknown) =>
      alarms(rawAlarm({ StateTransitionedTimestamp }))?.[0]?.sinceMs;
    expect(since(T / 1000)).toBe(T);
    expect(since("2026-12-29T14:00:00+02:00")).toBe(T);
    for (const none of [undefined, null, "", "yesterday", 0, {}]) expect(since(none)).toBeNull();
  });

  test("no output is no alarms; what has no name is skipped; anything else is no answer", () => {
    expect(parseAlarms("")).toEqual([]);
    expect(parseAlarms("{}")).toEqual([]);
    expect(alarms(5, {}, rawAlarm({ AlarmName: "" }), rawAlarm())).toHaveLength(1);
    for (const text of ["<html>", "[]", "5", '{"MetricAlarms":{}}', '{"CompositeAlarms":5}']) {
      expect(parseAlarms(text)).toBeNull();
    }
  });
});

describe("the changes", () => {
  test("say from what to what, the oldest first; AWS lists the newest first", () => {
    expect(
      changes(rawChange(3, "ALARM", "INSUFFICIENT_DATA"), rawChange(0, "OK", "ALARM")),
    ).toEqual({
      changes: [
        { name: "checkout-5xx", atMs: T, wasFiring: false, firing: true },
        { name: "checkout-5xx", atMs: T + 3 * MIN, wasFiring: true, firing: false },
      ],
      cut: false,
    });
  });

  test("the summary says it when the data cannot be read; without both it is skipped", () => {
    for (const HistoryData of [undefined, "{", "5", "{}", '{"newState":5}']) {
      const got = changes(rawChange(0, "OK", "ALARM", { HistoryData }));
      expect(got?.changes).toMatchObject([{ wasFiring: false, firing: true }]);
      expect(
        changes(rawChange(0, "OK", "ALARM", { HistoryData, HistorySummary: "?" }))?.changes,
      ).toEqual([]);
    }
    expect(changes(5, rawChange(0, "OK", "ALARM", { Timestamp: "?" }))?.changes).toEqual([]);
  });

  test("a list that goes on is cut", () => {
    const text = JSON.stringify({ AlarmHistoryItems: [], NextToken: "x" });
    expect(parseStateChanges(text)).toEqual({ changes: [], cut: true });
    expect(parseStateChanges("")).toEqual({ changes: [], cut: false });
    for (const other of ["<html>", "[]", '{"AlarmHistoryItems":{}}']) {
      expect(parseStateChanges(other)).toBeNull();
    }
  });
});

describe("when an alarm fired", () => {
  const FROM = -600;
  const change = (minute: number, firing: boolean, name = "a"): StateChange => ({
    name,
    atMs: T + minute * MIN,
    firing,
    wasFiring: !firing,
  });
  const inAlarm = (sinceMin: number | null, name = "a"): CloudwatchAlarm => ({
    name,
    description: "",
    sinceMs: sinceMin === null ? null : T + sinceMin * MIN,
    tellsNobody: false,
  });
  const fired = (list: StateChange[], now: CloudwatchAlarm[] = [], fromMin = FROM) =>
    firingAlarms({
      alarms: now,
      others: [],
      changes: list,
      fromMs: T + fromMin * MIN,
      nowMs: T,
      muteOf: () => "no",
    }).map((a) => ({
      known: a.sinceKnown,
      unbroken: a.series.unbroken === true,
      at: a.series.points.map(([ms]) => (ms - T) / MIN),
    }));

  test("from its beginning to its end, whatever the order of the list", () => {
    const expected = [{ known: true, unbroken: true, at: [-300, -100] }];
    expect(fired([change(-300, true), change(-100, false)])).toEqual(expected);
    expect(fired([change(-100, false), change(-300, true)])).toEqual(expected);
  });

  test("in ALARM now: until now, since its last beginning or since AWS says", () => {
    expect(fired([change(-50, true)], [inAlarm(-50)])).toEqual([
      { known: true, unbroken: true, at: [-50, 0] },
    ]);
    expect(fired([], [inAlarm(-9000)])).toEqual([{ known: true, unbroken: true, at: [-9000, 0] }]);
    expect(fired([], [inAlarm(5)])).toEqual([{ known: true, unbroken: true, at: [0] }]);
  });

  test("in ALARM now although the list ends with an end: a second time", () => {
    const list = [change(-110, true), change(-100, false)];
    expect(fired(list, [inAlarm(-1)])[0]?.at).toEqual([-110, -100, -1, 0]);
    expect(fired(list, [inAlarm(-110)])[0]?.at).toEqual([-110, -100, -80, -60, -40, -20, 0]);
  });

  test("before the list: from the first moment asked about, a point every 20 minutes", () => {
    expect(fired([change(-550, false)])).toEqual([
      { known: false, unbroken: false, at: [-600, -580, -560, -550] },
    ]);
  });

  test("AWS does not say since when: the same", () => {
    expect(fired([], [inAlarm(null)], -30)).toEqual([
      { known: false, unbroken: false, at: [-30, -10, 0] },
    ]);
    expect(fired([], [inAlarm(null)], 0)).toEqual([{ known: false, unbroken: false, at: [0] }]);
  });

  test("two times, and no moment twice", () => {
    const list = [change(-90, true), change(-60, false), change(-60, true), change(-50, false)];
    expect(fired(list)).toEqual([{ known: true, unbroken: false, at: [-90, -70, -60, -50] }]);
    expect(fired([...list, ...list])[0]?.at).toEqual([-90, -70, -60, -50]);
  });

  test("told twice that it fires: it began the first time", () => {
    const again = { ...change(-200, true), wasFiring: true };
    const list = [change(-300, true), again, change(-100, false)];
    expect(fired(list)).toEqual([{ known: true, unbroken: true, at: [-300, -100] }]);
  });

  test("a change that comes after this look is left for the next one", () => {
    expect(fired([change(1, true)])).toEqual([]);
    expect(fired([change(-5, true), change(1, false)], [inAlarm(-5)])[0]?.at).toEqual([-5, 0]);
  });

  test("a beginning without an end, and not in ALARM now: seen at its beginning only", () => {
    expect(fired([change(-300, true)])).toEqual([{ known: true, unbroken: true, at: [-300] }]);
  });

  test("1,000 changes of one alarm take no time and give one entry", () => {
    const list = Array.from({ length: 1_000 }, (_, i) => change(-590 + i * 0.5, i % 2 === 0));
    const startedAt = performance.now();
    expect(fired(list)).toHaveLength(1);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  test("each alarm is its own, in one line, with its text and its mute", () => {
    const got = firingAlarms({
      alarms: [{ ...inAlarm(-5, "a\nb"), description: "Too\nmany" }],
      others: [{ ...inAlarm(null, "over"), description: "It was" }],
      changes: [change(-50, true, "over"), change(-40, false, "over"), change(-9, true, "gone")],
      fromMs: T + FROM * MIN,
      nowMs: T,
      muteOf: (name) => (name === "over" ? "yes" : "no"),
    });
    expect(got.map((a) => [a.series.key.name, a.summary, a.muted])).toEqual([
      ["a b", "Too many", "no"],
      ["over", "It was", "yes"],
      ["gone", undefined, "no"],
    ]);
    expect(got[0]?.series.key).toMatchObject({ service: "", environment: "", severity: "" });
  });
});
