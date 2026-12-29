import { describe, expect, test } from "bun:test";

import { type AlertQuestion, decideAlert, type NearPage } from "./alert-decision.ts";

const T = 1_800_000_000_000;
const MIN = 60_000;
const page = (id: string, at: number, qualifies = true): NearPage => ({
  itemId: `pagerduty:${id}`,
  openedAtMs: T + at,
  qualifies,
});
const alert = (id: string, at: number) => ({ itemId: `prometheus:${id}`, openedAtMs: T + at });

/** An alert that began at T and was seen at once; a page tool is linked and was read 12 minutes later. */
function decide(over: Partial<AlertQuestion> = {}) {
  return decideAlert({
    openedAtMs: T,
    closedAtMs: null,
    baseline: false,
    reopenedAtMs: null,
    firstSeenMs: T,
    awakeSinceMs: T - 24 * 60 * MIN,
    nowMs: T + 12 * MIN,
    sinceMs: T - 60 * MIN,
    pages: [],
    ownAlerts: [],
    pagesReadMs: [T + 12 * MIN],
    ...over,
  });
}
const joined = (recordItemId: string) => ({ state: "joined" as const, recordItemId });
const own = { state: "own" as const };
const waiting = { state: "waiting" as const };
const skipped = { state: "skipped" as const };

describe("a page about the same outage", () => {
  test.each([
    ["30 minutes before", -30 * MIN, joined("pagerduty:P")],
    ["30 minutes after", 30 * MIN, joined("pagerduty:P")],
    ["later than that", 30 * MIN + 1, own],
    ["earlier than that", -30 * MIN - 1, own],
  ])("%s", (_name, at, answer) => {
    expect(decide({ pages: [page("P", at)] })).toEqual(answer);
  });

  test("the nearest one, then the earlier, then the smaller id", () => {
    const far = page("FAR", -20 * MIN);
    expect(decide({ pages: [far, page("NEAR", 5 * MIN)] })).toEqual(joined("pagerduty:NEAR"));
    const tie = [page("LATE", 5 * MIN), page("EARLY", -5 * MIN)];
    expect(decide({ pages: tie })).toEqual(joined("pagerduty:EARLY"));
    expect(decide({ pages: [page("B", 0), page("A", 0)] })).toEqual(joined("pagerduty:A"));
  });

  test("goes before a nearer alert that has a record", () => {
    const q = { pages: [page("P", 20 * MIN)], ownAlerts: [alert("b", MIN)] };
    expect(decide(q)).toEqual(joined("pagerduty:P"));
  });

  test("one that gets no record itself: the alert opens its own at once", () => {
    const q = { pages: [page("LOW", 0, false)], pagesReadMs: [null], nowMs: T };
    expect(decide(q)).toEqual(own);
    expect(decide({ ...q, ownAlerts: [alert("b", MIN)] })).toEqual(joined("prometheus:b"));
    expect(decide({ ...q, pages: [page("LOW", 31 * MIN, false)] })).toEqual(waiting);
  });
});

test("an earlier alert of the same outage that has a record, only within 30 minutes", () => {
  const q = { ownAlerts: [alert("far", -31 * MIN), alert("b", -29 * MIN)], pagesReadMs: [null] };
  expect(decide(q)).toEqual(joined("prometheus:b"));
  expect(decide({ ...q, ownAlerts: [alert("far", -31 * MIN)] })).toEqual(waiting);
});

describe("waiting for a page", () => {
  test("until every linked tool was read 10 minutes after the alert began", () => {
    expect(decide({ pagesReadMs: [T + 10 * MIN] })).toEqual(own);
    expect(decide({ pagesReadMs: [T + 10 * MIN - 1] })).toEqual(waiting);
    expect(decide({ pagesReadMs: [T + 12 * MIN, T + 9 * MIN] })).toEqual(waiting);
    expect(decide({ pagesReadMs: [T + 12 * MIN, null] })).toEqual(waiting);
  });

  test("not at all without a tool that could page", () => {
    expect(decide({ pagesReadMs: [], nowMs: T })).toEqual(own);
  });

  test("at most 30 minutes from when Nimbus first saw it", () => {
    const q = { pagesReadMs: [null], firstSeenMs: T + 5 * MIN };
    expect(decide({ ...q, nowMs: T + 35 * MIN - 1 })).toEqual(waiting);
    expect(decide({ ...q, nowMs: T + 35 * MIN })).toEqual(own);
  });

  test("one that fired again waits for the pages after that time", () => {
    const q = { reopenedAtMs: T + 3 * MIN };
    expect(decide({ ...q, pagesReadMs: [T + 12 * MIN] })).toEqual(waiting);
    expect(decide({ ...q, pagesReadMs: [T + 13 * MIN] })).toEqual(own);
  });

  test("after a night the pages get 10 minutes to arrive first", () => {
    const morning = T + 9 * 60 * MIN;
    const q = { pagesReadMs: [T + MIN], awakeSinceMs: morning };
    expect(decide({ ...q, nowMs: morning + 10 * MIN - 1 })).toEqual(waiting);
    expect(decide({ ...q, nowMs: morning + 10 * MIN })).toEqual(own);
  });
});

describe("alerts nobody asked about", () => {
  test("over or older than a day at the first read of the tool", () => {
    expect(decide({ baseline: true, pages: [page("P", 0)] })).toEqual(skipped);
  });

  test("one of those that fired again is decided like any other, also when it is over again", () => {
    const q = { baseline: true, reopenedAtMs: T + MIN };
    expect(decide({ ...q, pages: [page("P", 0)] })).toEqual(joined("pagerduty:P"));
    expect(decide(q)).toEqual(own);
    expect(decide({ ...q, closedAtMs: T + 2 * MIN })).toEqual(own);
    expect(decide({ ...q, closedAtMs: T + 2 * MIN, sinceMs: T + 5 * MIN })).toEqual(skipped);
  });

  test("over before alerts were decided on; one that still fires is decided", () => {
    const q = { sinceMs: T + 5 * MIN };
    expect(decide({ ...q, closedAtMs: T + 5 * MIN - 1 })).toEqual(skipped);
    expect(decide({ ...q, closedAtMs: T + 5 * MIN })).toEqual(own);
    expect(decide(q)).toEqual(own);
  });
});
