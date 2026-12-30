import { describe, expect, test } from "bun:test";
import { SyncRequestFailedError } from "../sync/types.ts";
import {
  alarm,
  CloudwatchWorld,
  cursorOf,
  DAY,
  DENIED,
  FAILED,
  HOUR,
  looking,
  seen,
} from "./testing/cloudwatch-world.ts";
import { t } from "./testing/prometheus-world.ts";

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

  test("the alarms: what went off meanwhile is read afterwards", async () => {
    const w = await looking();
    await w.run(0);
    w.alarms = [
      alarm([
        [10, true],
        [20, false],
      ]),
    ];
    w.override = (c) => (c === "describe-alarms" ? DENIED : undefined);
    await failing(w, 30);
    w.override = () => undefined;
    await w.run(3 * DAY);
    expect(seen(w)).toEqual([["checkout-5xx", "closed", 10, false]]);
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

  test("a history that is cut: one that fired before it is not older than its oldest entry", async () => {
    const w = await looking();
    const item = (name: string, minute: number, from: string, to: string) => ({
      AlarmName: name,
      Timestamp: new Date(t(minute)).toISOString(),
      HistorySummary: `Alarm updated from ${from} to ${to}`,
    });
    const text = JSON.stringify({
      AlarmHistoryItems: [
        item("before", 3 * HOUR, "ALARM", "OK"),
        item("oldest", 2 * HOUR, "ALARM", "OK"),
      ],
      NextToken: "more",
    });
    w.override = (c) => (c === "describe-alarm-history" ? { ok: true, text } : undefined);
    await w.run(DAY);
    expect(seen(w).filter(([name]) => name === "before")).toEqual([
      ["before", "closed", 2 * HOUR, false],
    ]);
  });

  test("more than 500 new alarms: the rest is left out, and the run says so", async () => {
    const w = await looking();
    w.alarms = Array.from({ length: 501 }, (_, i) =>
      alarm([[-1, true]], { name: `a${String(i)}` }),
    );
    expect((await w.run(0)).truncated).toBe("alert cap");
    expect(w.alerts()).toHaveLength(500);
  });

  test("a clock that was set back: the history is asked up to now, not from the future", async () => {
    const w = await looking();
    await w.run(DAY);
    w.commands();
    w.asked.splice(0);
    await w.run(0);
    const asked = w.asked.find((a) => a[1] === "describe-alarm-history") ?? [];
    expect(asked[asked.indexOf("--start-date") + 1]).toBe(new Date(t(0)).toISOString());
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
