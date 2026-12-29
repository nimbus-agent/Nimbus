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
