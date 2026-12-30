import { describe, expect, test } from "bun:test";
import {
  type AlertKey,
  type AlertSeries,
  advanceEpisodes,
  alertKeyHash,
  cleanLabel,
  type Episode,
  mergeSeries,
  type StoredEpisode,
} from "./alert-episodes.ts";

const T0 = Date.UTC(2026, 11, 29, 12, 0, 0);
const t = (min: number): number => T0 + min * 60_000;
const KEY: AlertKey = {
  name: "HighErrorRate",
  service: "checkout",
  environment: "production",
  severity: "critical",
};
const HASH = alertKeyHash(KEY);

function seen(minutes: readonly number[], instances = 1, key: AlertKey = KEY): AlertSeries {
  return { key, points: minutes.map((m) => [t(m), instances] as const) };
}

function stored(over: Partial<StoredEpisode> = {}): StoredEpisode {
  return {
    externalId: `${HASH}:${t(0)}`,
    keyHash: HASH,
    key: KEY,
    status: "open",
    openedAtMs: t(0),
    openedExact: true,
    lastSeenAtMs: t(20),
    closedAtMs: null,
    reopenedAtMs: null,
    instances: 1,
    baseline: false,
    muted: "unknown",
    preview: "",
    ...over,
  };
}

/** What a run that stored this episode finds the next time. */
function asStored(e: Episode): StoredEpisode {
  const { previous: _previous, ...rest } = e;
  return { ...rest, baseline: false, muted: "unknown", preview: "" };
}

function advance(input: {
  stored?: readonly StoredEpisode[];
  seen?: readonly AlertSeries[];
  from?: number;
  now: number;
}): Episode[] {
  return advanceEpisodes({
    stored: input.stored ?? [],
    seen: input.seen ?? [],
    fromMs: t(input.from ?? -60),
    nowMs: input.now,
  });
}

describe("advanceEpisodes", () => {
  test("an alert seen for the first time is one open episode", () => {
    expect(advance({ seen: [seen([5, 6, 7], 3)], now: t(7) })).toEqual([
      {
        externalId: `${HASH}:${t(5)}`,
        keyHash: HASH,
        key: KEY,
        status: "open",
        openedAtMs: t(5),
        openedExact: true,
        lastSeenAtMs: t(7),
        closedAtMs: null,
        reopenedAtMs: null,
        instances: 3,
        previous: null,
      },
    ]);
  });

  test("one that fires at the first moment asked about may have begun earlier", () => {
    expect(advance({ seen: [seen([5, 6, 7])], from: 5, now: t(7) })[0]?.openedExact).toBe(false);
  });

  test("quiet for less than ten minutes changes nothing", () => {
    expect(advance({ stored: [stored()], now: t(30) - 1000 })).toEqual([]);
    expect(advance({ stored: [stored()], now: t(23) })).toEqual([]);
  });

  test("ten quiet minutes close it at the last moment it was seen", () => {
    const before = stored({ openedExact: false, instances: 7 });
    expect(advance({ stored: [before], now: t(30) })).toEqual([
      {
        externalId: before.externalId,
        keyHash: HASH,
        key: KEY,
        status: "closed",
        openedAtMs: t(0),
        openedExact: false,
        lastSeenAtMs: t(20),
        closedAtMs: t(20),
        reopenedAtMs: null,
        instances: 7,
        previous: before,
      },
    ]);
  });

  test("firing again within thirty minutes opens the same episode again", () => {
    const before = stored({ status: "closed", closedAtMs: t(20) });
    const [again, ...rest] = advance({ stored: [before], seen: [seen([49])], now: t(49) });
    expect(rest).toEqual([]);
    expect(again).toMatchObject({
      externalId: before.externalId,
      status: "open",
      openedAtMs: t(0),
      closedAtMs: null,
      reopenedAtMs: t(49),
      lastSeenAtMs: t(49),
    });
  });

  test("one that was left out at the first read and has stopped: firing again is a new episode", () => {
    const before = stored({ status: "closed", closedAtMs: t(20), baseline: true });
    const again = `${HASH}:${t(33)}`;
    // The minutes before are read once more, together with the new ones.
    const out = advance({ stored: [before], seen: [seen([19, 20, 33, 34])], from: 18, now: t(34) });
    expect(out.map((e) => [e.externalId, e.previous, e.openedExact])).toEqual([
      [again, null, true],
    ]);
    const next = advance({
      stored: [before, asStored(out[0] as Episode)],
      seen: [seen([20, 33, 34, 35])],
      from: 19,
      now: t(35),
    });
    expect(next.map((e) => [e.externalId, e.lastSeenAtMs])).toEqual([[again, t(35)]]);
  });

  test("one that was left out and has not stopped goes on", () => {
    const before = stored({ baseline: true });
    const out = advance({ stored: [before], seen: [seen([21, 35])], now: t(35) });
    expect(out.map((e) => e.externalId)).toEqual([before.externalId]);
  });

  test("firing again after thirty minutes is a new episode", () => {
    const before = stored({ status: "closed", closedAtMs: t(20) });
    const out = advance({ stored: [before], seen: [seen([50])], now: t(50) });
    expect(out.map((e) => [e.externalId, e.previous])).toEqual([[`${HASH}:${t(50)}`, null]]);
  });

  test("a later reopening keeps its own time while the alert goes on", () => {
    const before = stored({ reopenedAtMs: t(15) });
    const out = advance({ stored: [before], seen: [seen([21, 22])], now: t(22) });
    expect(out[0]).toMatchObject({ status: "open", reopenedAtMs: t(15), lastSeenAtMs: t(22) });
  });

  test("an open episode that was not looked at for hours ends where it was last seen", () => {
    const out = advance({ stored: [stored()], seen: [seen([500])], now: t(500) });
    expect(out.map((e) => [e.status, e.openedAtMs, e.closedAtMs])).toEqual([
      ["closed", t(0), t(20)],
      ["open", t(500), null],
    ]);
  });

  test("a long gap inside one answer makes two episodes, each with its own count", () => {
    const series: AlertSeries = {
      key: KEY,
      points: [
        [t(1), 40],
        [t(2), 40],
        [t(40), 3],
        [t(41), 3],
      ],
    };
    const out = advance({ seen: [series], now: t(41) });
    expect(out.map((e) => [e.openedAtMs, e.status, e.instances])).toEqual([
      [t(1), "closed", 40],
      [t(40), "open", 3],
    ]);
  });

  test("of two stored episodes the later one is continued", () => {
    const first = stored({
      externalId: `${HASH}:${t(-9)}`,
      openedAtMs: t(-9),
      lastSeenAtMs: t(0),
      status: "closed",
      closedAtMs: t(0),
    });
    const second = stored({
      externalId: `${HASH}:${t(10)}`,
      openedAtMs: t(10),
      status: "closed",
      closedAtMs: t(20),
    });
    for (const order of [
      [first, second],
      [second, first],
    ]) {
      const out = advance({ stored: order, seen: [seen([25])], now: t(25) });
      expect(out.map((e) => e.externalId)).toEqual([second.externalId]);
    }
  });

  test("reading the same minutes twice changes nothing", () => {
    const answer = [seen([5, 6, 7], 3)];
    const once = advance({ seen: answer, now: t(7) }).map(asStored);
    expect(once).toHaveLength(1);
    expect(advance({ stored: once, seen: answer, now: t(7) })).toEqual([]);
  });

  test("minutes inside a stored episode that is over change nothing", () => {
    const over = stored({ status: "closed", closedAtMs: t(20), instances: 9 });
    expect(advance({ stored: [over], seen: [seen([5, 6], 2)], now: t(60) })).toEqual([]);
  });

  test("a server clock set back does not open what is over", () => {
    const over = stored({ status: "closed", closedAtMs: t(20) });
    expect(advance({ stored: [over], now: t(25) })).toEqual([]);
    expect(advance({ stored: [over], now: t(10) })).toEqual([]);
  });

  test("an alert last seen by a clock that ran ahead ends ten minutes after the clock is right", () => {
    const ahead = stored({ lastSeenAtMs: t(500) });
    const [now30] = advance({ stored: [ahead], now: t(30) });
    expect(now30).toMatchObject({ status: "open", lastSeenAtMs: t(30) });
    const [now40] = advance({ stored: [asStored(now30 as Episode)], now: t(40) });
    expect(now40).toMatchObject({ status: "closed", closedAtMs: t(30) });
  });

  test("and goes on as the same alert when it still fires", () => {
    const ahead = stored({ lastSeenAtMs: t(500) });
    const [first] = advance({ stored: [ahead], seen: [seen([28, 29, 30])], now: t(30) });
    const next = advance({
      stored: [asStored(first as Episode)],
      seen: [seen([28, 29, 30, 31, 32])],
      now: t(32),
    });
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ externalId: `${HASH}:${t(0)}`, status: "open" });
    expect(next[0]?.lastSeenAtMs).toBe(t(32));
  });

  test("one that only began on the wrong clock is closed, and what fires now is a new alert", () => {
    const later = stored({
      externalId: `${HASH}:${t(480)}`,
      openedAtMs: t(480),
      lastSeenAtMs: t(500),
    });
    const both = advance({ stored: [later], seen: [seen([29, 30])], now: t(30) });
    expect(both.map((e) => [e.openedAtMs, e.status])).toEqual([
      [t(29), "open"],
      [t(480), "closed"],
    ]);
  });

  test("one that ended on the wrong clock does not swallow what fires now", () => {
    const over = stored({ status: "closed", lastSeenAtMs: t(500), closedAtMs: t(500) });
    const found = advance({ stored: [over], seen: [seen([29, 30])], now: t(30) });
    expect(found.map((e) => [e.openedAtMs, e.status])).toEqual([[t(29), "open"]]);
  });

  test("each severity is its own alert", () => {
    const warning = { ...KEY, severity: "warning" };
    const out = advance({ seen: [seen([5]), seen([5], 1, warning)], now: t(5) });
    expect(out.map((e) => e.key.severity).sort()).toEqual(["critical", "warning"]);
    expect(new Set(out.map((e) => e.externalId)).size).toBe(2);
  });

  test("several series of one alert are one episode, in any order", () => {
    const out = advance({ seen: [seen([6, 7], 2), seen([7, 5], 1)], now: t(7) });
    expect(out.map((e) => [e.openedAtMs, e.instances])).toEqual([[t(5), 3]]);
  });

  test("an empty answer creates nothing", () => {
    expect(advance({ now: t(0) })).toEqual([]);
    expect(advance({ seen: [seen([])], now: t(0) })).toEqual([]);
  });
});

describe("one unbroken time", () => {
  const DAY = 24 * 60;
  const unbroken = (from: number, now: number): AlertSeries => ({
    key: KEY,
    points: [
      [t(from), 2],
      [t(now), 2],
    ],
    unbroken: true,
  });
  const run = (series: AlertSeries, known: readonly StoredEpisode[], now: number): Episode[] =>
    advanceEpisodes({ stored: known, seen: [series], fromMs: t(now), nowMs: t(now) });

  test("three weeks are one episode, and its beginning is exact", () => {
    const [e, ...more] = run(unbroken(-21 * DAY, 0), [], 0);
    expect(more).toEqual([]);
    expect(e).toMatchObject({
      externalId: `${HASH}:${t(-21 * DAY)}`,
      status: "open",
      openedAtMs: t(-21 * DAY),
      openedExact: true,
      lastSeenAtMs: t(0),
      instances: 2,
    });
  });

  test("without the mark the same two points are two episodes", () => {
    const { key, points } = unbroken(-21 * DAY, 0);
    expect(run({ key, points }, [], 0)).toHaveLength(2);
  });

  test("one that begins now is exact too", () => {
    const only: AlertSeries = { key: KEY, points: [[t(0), 1]], unbroken: true };
    expect(run(only, [], 0)[0]?.openedExact).toBe(true);
  });

  const leftOut = stored({
    status: "closed",
    lastSeenAtMs: t(20),
    closedAtMs: t(20),
    baseline: true,
  });

  test("left out, gone for 45 minutes and back with the same beginning: the same episode", () => {
    const [e, ...more] = run(unbroken(0, 65), [leftOut], 65);
    expect(more).toEqual([]);
    expect(e).toMatchObject({ externalId: leftOut.externalId, status: "open", openedAtMs: t(0) });
    expect(e?.previous?.baseline).toBe(true);
  });

  test("left out, and back with a later beginning: a new episode", () => {
    const [e, ...more] = run(unbroken(25, 30), [leftOut], 30);
    expect(more).toEqual([]);
    expect(e).toMatchObject({ externalId: `${HASH}:${t(25)}`, previous: null });
  });

  test("mergeSeries keeps the mark only when every series has it", () => {
    const { key, points } = unbroken(0, 5);
    expect(mergeSeries([unbroken(0, 5), unbroken(1, 5)])[0]?.unbroken).toBe(true);
    expect(mergeSeries([unbroken(0, 5), { key, points }])[0]?.unbroken).toBeUndefined();
  });
});

describe("alertKeyHash", () => {
  test("does not mix up neighbouring labels", () => {
    const key = (name: string, service: string): AlertKey => ({ ...KEY, name, service });
    expect(alertKeyHash(key("a", "b"))).not.toBe(alertKeyHash(key("ab", "")));
    expect(alertKeyHash(KEY)).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("mergeSeries", () => {
  test("two windows that follow each other give one sighting without a gap", () => {
    const merged = mergeSeries([seen([3, 4]), seen([1, 2])]);
    expect(merged).toEqual([seen([1, 2, 3, 4])]);
  });

  test("two series of one alert are added up minute by minute", () => {
    const [one, ...rest] = mergeSeries([seen([1, 2], 3), seen([2], 2)]);
    expect(rest).toEqual([]);
    expect(one?.points).toEqual([
      [t(1), 3],
      [t(2), 5],
    ]);
  });
});

describe("cleanLabel", () => {
  test("gives one short printable line", () => {
    expect(cleanLabel("a\nb\u0007c")).toBe("a b c");
    expect(cleanLabel("x".repeat(10_000))).toHaveLength(200);
    expect(cleanLabel("abcdef", 3)).toBe("abc");
    expect(cleanLabel(5)).toBe("");
  });
});
