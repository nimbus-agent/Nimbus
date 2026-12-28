import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { getConnectorHealthHistory } from "../connectors/health.ts";
import { readSyncTelemetrySeed } from "../incident/sync-anomaly-findings.ts";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import {
  runSyncLogPrune,
  SYNC_LOG_PRUNE_INTERVAL_MS,
  startSyncLogRetention,
} from "./sync-log-retention.ts";

const DAY = 86_400_000;
const NOW = 1000 * DAY;

let db: Database;
beforeEach(() => {
  db = openMemoryIndexDatabase();
});
afterEach(() => {
  db.close();
});

function run(service: string, daysAgo: number, error: string | null = null): void {
  db.run(
    "INSERT INTO sync_telemetry (service, started_at, duration_ms, error_msg) VALUES (?, ?, 5, ?)",
    [service, NOW - daysAgo * DAY, error],
  );
}

function transition(connector: string, daysAgo: number): void {
  db.run(
    "INSERT INTO connector_health_history (connector_id, to_state, occurred_at) VALUES (?, 'healthy', ?)",
    [connector, NOW - daysAgo * DAY],
  );
}

function ages(table: "sync_telemetry" | "connector_health_history", where = "1"): number[] {
  const col = table === "sync_telemetry" ? "started_at" : "occurred_at";
  const rows = db.query(`SELECT ${col} AS at FROM ${table} WHERE ${where} ORDER BY at DESC`).all();
  return (rows as { at: number }[]).map((r) => (NOW - r.at) / DAY);
}

const noYield = async (): Promise<void> => {};
const prune = (extra: { keepNewest?: number; batchSize?: number; stopped?: () => boolean } = {}) =>
  runSyncLogPrune(db, { nowMs: NOW, yieldToEventLoop: noYield, keepNewest: 2, ...extra });

describe("runSyncLogPrune", () => {
  test("deletes rows older than 30 days from both logs and keeps the 30th day itself", async () => {
    for (const d of [1, 29, 30, 31, 90]) {
      run("github", d);
      transition("github", d);
    }
    expect(await prune()).toBe(4);
    expect(ages("sync_telemetry")).toEqual([1, 29, 30]);
    expect(ages("connector_health_history")).toEqual([1, 29, 30]);
  });

  test("keeps the newest rows of a quiet connector at any age, each connector apart", async () => {
    for (const d of [100, 200, 300]) {
      run("quiet", d);
      transition("quiet", d);
    }
    for (const d of [1, 2, 40]) run("busy", d);
    await prune();
    expect(ages("sync_telemetry", "service = 'quiet'")).toEqual([100, 200]);
    expect(ages("sync_telemetry", "service = 'busy'")).toEqual([1, 2]);
    expect(ages("connector_health_history")).toEqual([100, 200]);
  });

  test("a connector that only fails keeps its last successful runs for the anomaly baseline", async () => {
    for (const d of [60, 61, 62]) run("jira", d);
    for (const d of [1, 2, 3, 50]) run("jira", d, "401");
    await prune();
    expect(ages("sync_telemetry", "error_msg IS NULL")).toEqual([60, 61]);
    expect(ages("sync_telemetry", "error_msg IS NOT NULL")).toEqual([1, 2, 3]);
    expect(readSyncTelemetrySeed(db, 30).get("sync:duration_ms:jira")).toEqual([5, 5]);
  });

  test("the default keeps the 500 transitions `connector history` can show", async () => {
    db.run("BEGIN");
    for (let i = 0; i < 503; i++) transition("github", 40 + i);
    db.run("COMMIT");
    expect(await runSyncLogPrune(db, { nowMs: NOW, yieldToEventLoop: noYield })).toBe(3);
    expect(getConnectorHealthHistory(db, "github", 500)).toHaveLength(500);
  });

  test("a backlog larger than one batch is drained in one pass, yielding between batches", async () => {
    for (let i = 0; i < 9; i++) run("github", 40 + i);
    let yields = 0;
    const deleted = await runSyncLogPrune(db, {
      nowMs: NOW,
      keepNewest: 2,
      batchSize: 3,
      yieldToEventLoop: async () => {
        yields += 1;
      },
    });
    expect(deleted).toBe(7);
    expect(yields).toBe(3);
  });

  test("stops between batches when asked", async () => {
    for (let i = 0; i < 9; i++) run("github", 40 + i);
    let checks = 0;
    const deleted = await prune({ batchSize: 3, stopped: () => ++checks > 2 });
    expect(deleted).toBe(3);
  });
});

describe("startSyncLogRetention", () => {
  function fakeTimer() {
    const t = { fire: () => {}, ms: 0, cleared: false };
    const setTimer = (fn: () => void, ms: number) => {
      t.fire = fn;
      t.ms = ms;
      return {
        clear: () => {
          t.cleared = true;
        },
      };
    };
    return { t, setTimer };
  }

  function fillOld(): void {
    db.run("BEGIN");
    for (let i = 0; i < 501; i++) run("github", 40 + i);
    db.run("COMMIT");
  }

  test("prunes at start, again on the daily tick, and not after stop", async () => {
    const { t, setTimer } = fakeTimer();
    fillOld();
    const h = startSyncLogRetention(db, { nowMs: () => NOW, setTimer });
    await h.idle();
    expect(ages("sync_telemetry")).toHaveLength(500);
    expect(t.ms).toBe(SYNC_LOG_PRUNE_INTERVAL_MS);

    run("github", 39);
    t.fire();
    await h.idle();
    expect(ages("sync_telemetry")).toHaveLength(500);

    h.stop();
    expect(t.cleared).toBe(true);
    run("github", 38);
    t.fire();
    await h.idle();
    expect(ages("sync_telemetry")).toHaveLength(501);
  });

  test("does not run two passes at once", async () => {
    const { t, setTimer } = fakeTimer();
    let yields = 0;
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = startSyncLogRetention(db, {
      nowMs: () => NOW,
      setTimer,
      yieldToEventLoop: () => {
        yields += 1;
        return gate;
      },
    });
    t.fire();
    expect(yields).toBe(1);
    release();
    await h.idle();
  });

  test("a failing pass does not escape, and the real timer can be stopped", async () => {
    db.run("DROP TABLE sync_telemetry");
    const h = startSyncLogRetention(db);
    await h.idle();
    h.stop();
    expect(ages("connector_health_history")).toEqual([]);
  });
});
