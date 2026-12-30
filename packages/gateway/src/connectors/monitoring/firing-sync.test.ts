import { describe, expect, test } from "bun:test";
import type { SyncContext } from "../../sync/types.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../connector-sync-test-helpers.ts";
import { storedAlerts } from "../testing/prometheus-world.ts";
import { type AlertKey, alertKeyHash, type MuteState } from "./alert-episodes.ts";
import type { FiringAlert } from "./firing-alerts.ts";
import { cursorOf, type FiringMarks, marksOf, storeFiringAlerts } from "./firing-sync.ts";

const MIN = 60_000;
const T = Date.UTC(2026, 11, 29);
const DAYS = 24 * 60 * MIN;
const NEW: FiringMarks = { alertsRead: false, leftSome: false };
const READ: FiringMarks = { alertsRead: true, leftSome: false };
const KEY: AlertKey = { name: "Down", service: "checkout", environment: "", severity: "P1" };

function firing(
  sinceMs: number | null,
  nowMs: number,
  over: { key?: AlertKey; muted?: MuteState } = {},
): FiringAlert {
  const key = over.key ?? KEY;
  const from = sinceMs ?? nowMs;
  return {
    keyHash: alertKeyHash(key),
    sinceMs: from,
    sinceKnown: sinceMs !== null,
    series: {
      key,
      points: from < nowMs ? [[from, 1] as const, [nowMs, 1] as const] : [[nowMs, 1] as const],
      ...(sinceMs === null ? {} : { unbroken: true as const }),
    },
    summary: undefined,
    muted: over.muted ?? "no",
  };
}

function world() {
  const db = createMemoryIndexDb();
  const ctx: SyncContext = syncTestContext(db, createStubVault({}), "grafana");
  return { ctx, metas: () => storedAlerts(db, "grafana").map((a) => a.meta) };
}

describe("an alert whose beginning the tool does not say", () => {
  test("counts from the first look, and is left out when that is the first read of all", () => {
    const { ctx, metas } = world();
    storeFiringAlerts(ctx, "grafana", { firing: [firing(null, T)], marks: NEW, nowMs: T });
    expect(metas()).toHaveLength(1);
    expect(metas()[0]).toMatchObject({ opened_at_ms: T, opened_exact: false, baseline: true });
  });

  test("is an alert like any other at a later look", () => {
    const { ctx, metas } = world();
    storeFiringAlerts(ctx, "grafana", { firing: [firing(null, T)], marks: READ, nowMs: T });
    expect(metas()[0]).toMatchObject({ opened_at_ms: T, opened_exact: false, baseline: false });
  });

  test("stays one item from look to look", () => {
    const { ctx, metas } = world();
    let marks = READ;
    for (let i = 0; i < 10; i++) {
      const nowMs = T + i * 2 * MIN;
      marks = storeFiringAlerts(ctx, "grafana", {
        firing: [firing(null, nowMs)],
        marks,
        nowMs,
      }).marks;
    }
    expect(metas()).toHaveLength(1);
    expect(metas()[0]).toMatchObject({
      status: "open",
      opened_at_ms: T,
      last_seen_ms: T + 18 * MIN,
    });
  });
});

test("a known beginning: only one older than a day is left out at the first read", () => {
  const { ctx, metas } = world();
  const key = { ...KEY, name: "Old" };
  storeFiringAlerts(ctx, "grafana", {
    firing: [firing(T - MIN, T), firing(T - 2 * DAYS, T, { key })],
    marks: NEW,
    nowMs: T,
  });
  const byName = Object.fromEntries(metas().map((m) => [String(m["alert_name"]), m["baseline"]]));
  expect(byName).toEqual({ Down: false, Old: true });
});

test("whether it is muted may be unknown, and stays so when it ends", () => {
  const { ctx, metas } = world();
  const muted = "unknown";
  const alerts = [firing(T - MIN, T, { muted })];
  storeFiringAlerts(ctx, "grafana", { firing: alerts, marks: READ, nowMs: T });
  expect(metas()[0]?.["muted"]).toBe("unknown");
  storeFiringAlerts(ctx, "grafana", { firing: [], marks: READ, nowMs: T + 12 * MIN });
  expect(metas()[0]).toMatchObject({ status: "closed", muted: "unknown" });
});

test("the marks go through the cursor; a cursor of before is a first read", () => {
  const P = "nimbus-x1:";
  for (const marks of [NEW, READ, { alertsRead: true, leftSome: true }]) {
    expect(marksOf(cursorOf(P, marks), P)).toEqual(marks);
  }
  expect(marksOf(null, P)).toEqual(NEW);
  expect(marksOf("something else", P)).toEqual(NEW);
});

describe("no beginning, and a long pause", () => {
  const HOURS = 60 * MIN;

  test("one that is still listed is the same alert, left out at the first read or not", () => {
    for (const marks of [NEW, READ]) {
      const { ctx, metas } = world();
      storeFiringAlerts(ctx, "grafana", { firing: [firing(null, T)], marks, nowMs: T });
      for (const nowMs of [T + 2 * HOURS, T + 10 * HOURS]) {
        storeFiringAlerts(ctx, "grafana", { firing: [firing(null, nowMs)], marks: READ, nowMs });
      }
      expect(metas()).toHaveLength(1);
      expect(metas()[0]).toMatchObject({
        status: "open",
        opened_at_ms: T,
        last_seen_ms: T + 10 * HOURS,
        baseline: marks === NEW,
      });
    }
  });

  test("one that was seen to be over is a new alert", () => {
    const { ctx, metas } = world();
    const look = (nowMs: number, alerts: FiringAlert[]) =>
      storeFiringAlerts(ctx, "grafana", { firing: alerts, marks: READ, nowMs });
    look(T, [firing(null, T)]);
    look(T + 15 * MIN, []);
    look(T + 2 * HOURS, [firing(null, T + 2 * HOURS)]);
    expect(metas().map((m) => [m["status"], m["opened_at_ms"]])).toEqual([
      ["closed", T],
      ["open", T + 2 * HOURS],
    ]);
  });

  test("one that was left out and over is new, however soon it comes back", () => {
    const { ctx, metas } = world();
    const look = (minute: number, marks: FiringMarks, isListed: boolean) => {
      const nowMs = T + minute * MIN;
      storeFiringAlerts(ctx, "grafana", {
        firing: isListed ? [firing(null, nowMs)] : [],
        marks,
        nowMs,
      });
    };
    look(0, NEW, true);
    look(15, READ, false);
    look(20, READ, true);
    expect(metas().map((m) => [m["status"], m["baseline"]])).toEqual([
      ["closed", true],
      ["open", false],
    ]);
  });

  test("one whose beginning is known began then, whatever was open before", () => {
    const { ctx, metas } = world();
    const look = (sinceMs: number, nowMs: number) =>
      storeFiringAlerts(ctx, "grafana", { firing: [firing(sinceMs, nowMs)], marks: READ, nowMs });
    look(T, T);
    look(T + 2 * HOURS, T + 3 * HOURS);
    expect(metas().map((m) => [m["status"], m["opened_at_ms"]])).toEqual([
      ["closed", T],
      ["open", T + 2 * HOURS],
    ]);
  });

  test("a clock that was ahead makes no second alert", () => {
    const { ctx, metas } = world();
    for (const nowMs of [T, T - 2 * MIN]) {
      storeFiringAlerts(ctx, "grafana", { firing: [firing(null, nowMs)], marks: READ, nowMs });
    }
    expect(metas()).toHaveLength(1);
    expect(metas()[0]?.["status"]).toBe("open");
  });
});

test("a tool that cannot say whether an alert is muted leaves what it said before", () => {
  const { ctx, metas } = world();
  const seen: unknown[] = [];
  for (const [i, muted] of (["unknown", "yes", "unknown", "no", "unknown"] as const).entries()) {
    const nowMs = T + i * 2 * MIN;
    storeFiringAlerts(ctx, "grafana", {
      firing: [firing(T, nowMs, { muted })],
      marks: READ,
      nowMs,
    });
    seen.push(metas()[0]?.["muted"]);
  }
  expect(seen).toEqual(["unknown", "yes", "yes", "no", "no"]);
});

describe("a tool that also says what happened since the last look", () => {
  /** Fired from and to these minutes, each time with a point every 20 minutes. */
  function past(
    times: readonly (readonly [number, number])[],
    muted: MuteState = "no",
  ): FiringAlert {
    const points = times.flatMap(([from, to]) => {
      const minutes = [];
      for (let m = from; m < to; m += 20) minutes.push(m);
      return [...minutes, to].map((m) => [T + m * MIN, 1] as const);
    });
    return {
      keyHash: alertKeyHash(KEY),
      sinceMs: points[0]?.[0] ?? T,
      sinceKnown: true,
      series: { key: KEY, points },
      summary: "too many errors",
      muted,
    };
  }
  function looking() {
    const { ctx, metas } = world();
    return {
      look: (from: number, now: number, firing: FiringAlert[], marks = READ) =>
        storeFiringAlerts(ctx, "grafana", {
          firing,
          marks,
          nowMs: T + now * MIN,
          fromMs: T + from * MIN,
        }),
      seen: () =>
        metas().map((m) => [
          m["status"],
          (Number(m["opened_at_ms"]) - T) / MIN,
          m["opened_exact"],
          m["baseline"],
        ]),
      metas,
    };
  }

  test("one that began and ended in between is stored with its times and its mute", () => {
    const { look, metas } = looking();
    look(0, 120, [past([[10, 50]], "yes")]);
    expect(metas()).toHaveLength(1);
    expect(metas()[0]).toMatchObject({
      status: "closed",
      opened_at_ms: T + 10 * MIN,
      opened_exact: true,
      closed_at_ms: T + 50 * MIN,
      muted: "yes",
      baseline: false,
    });
  });

  test("two times 40 minutes apart are two alerts, 20 minutes apart one", () => {
    const two = looking();
    two.look(0, 200, [
      past([
        [10, 20],
        [60, 70],
      ]),
    ]);
    expect(two.seen()).toEqual([
      ["closed", 10, true, false],
      ["closed", 60, true, false],
    ]);
    const one = looking();
    one.look(0, 200, [
      past([
        [10, 20],
        [40, 70],
      ]),
    ]);
    expect(one.seen()).toEqual([["closed", 10, true, false]]);
  });

  test("the stored one goes on when it came back within 30 minutes, long before this look", () => {
    const { look, seen, metas } = looking();
    look(0, 10, [past([[1, 10]])]);
    look(12, 20, []);
    look(12, 300, [past([[35, 60]])]);
    expect(seen()).toEqual([["closed", 1, true, false]]);
    expect(metas()[0]?.["closed_at_ms"]).toBe(T + 60 * MIN);
  });

  test("an open one that ended and began again two hours later is two", () => {
    const { look, seen } = looking();
    look(0, 10, [past([[1, 10]])]);
    look(5, 300, [
      {
        ...past([
          [5, 60],
          [180, 300],
        ]),
        sinceKnown: false,
      },
    ]);
    expect(seen()).toEqual([
      ["closed", 1, true, false],
      ["open", 180, true, false],
    ]);
  });

  test("the first read leaves out what was over, and what fired from before the time asked about", () => {
    const { look, seen } = looking();
    look(
      0,
      600,
      [
        {
          ...past([
            [0, 120],
            [590, 600],
          ]),
          sinceKnown: false,
        },
      ],
      NEW,
    );
    expect(seen()).toEqual([
      ["closed", 0, false, true],
      ["open", 590, true, false],
    ]);
    const other = looking();
    other.look(0, 600, [past([[100, 300]])], NEW);
    expect(other.seen()).toEqual([["closed", 100, true, true]]);
  });

  test("over for five minutes at the first read still counts as firing", () => {
    const { look, seen } = looking();
    look(0, 600, [past([[560, 595]])], NEW);
    expect(seen()).toEqual([["open", 560, true, false]]);
  });

  test("one that was last known to fire before the last look does not go back in time", () => {
    const { look, metas } = looking();
    look(0, 10, [past([[1, 10]])]);
    look(5, 12, [{ ...past([[5, 5]]), sinceKnown: false }]);
    expect(metas()).toHaveLength(1);
    expect(metas()[0]).toMatchObject({ opened_at_ms: T + MIN, last_seen_ms: T + 10 * MIN });
  });
});
