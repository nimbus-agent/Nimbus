import { describe, expect, test } from "bun:test";
import { getConnectorHealth } from "../connectors/health.ts";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { httpFailed, roundFailed } from "./request-failed.ts";
import { SyncScheduler } from "./scheduler.ts";
import { loadSchedulerState } from "./scheduler-store.ts";
import { sleep, testContext } from "./testing/scheduler.test-helpers.ts";
import type { Syncable, SyncResult } from "./types.ts";

const INTERVAL_MS = 3_600_000;

const OK: SyncResult = {
  cursor: "c-ok",
  itemsUpserted: 0,
  itemsDeleted: 0,
  hasMore: false,
  durationMs: 0,
};

/** Succeeds while `failing` is false; otherwise the service refuses the request. */
function flaky(intervalMs = INTERVAL_MS): Syncable & { failing: boolean; runs: number } {
  const c = {
    serviceId: "svc",
    defaultIntervalMs: intervalMs,
    initialSyncDepthDays: 30,
    failing: false,
    runs: 0,
    sync(): Promise<SyncResult> {
      c.runs += 1;
      return c.failing ? Promise.reject(httpFailed("svc list", 503)) : Promise.resolve(OK);
    },
  };
  return c;
}

describe("a run whose main request failed", () => {
  test("a failed round over several runs stores where the next one starts, still as a failure", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(testContext(db), {}, { random: () => 0 });
    const c = flaky();
    sched.register({
      ...c,
      sync: () =>
        c.failing
          ? Promise.reject(roundFailed("svc parts: HTTP 500", "c-next"))
          : c.sync(null as never, null),
    });
    await sched.forceSync("svc");
    const before = loadSchedulerState(db, "svc");
    c.failing = true;
    await expect(sched.forceSync("svc")).rejects.toThrow("svc parts: HTTP 500");
    await sched.stop();
    const row = loadSchedulerState(db, "svc");
    expect(row?.cursor).toBe("c-next");
    expect(row?.status).toBe("backoff");
    expect(row?.error_msg).toBe("svc parts: HTTP 500");
    expect(row?.last_sync_at).toBe(before?.last_sync_at ?? null);
  });

  test("is recorded as failed, keeps cursor and last sync, and waits one interval every time", async () => {
    const db = openMemoryIndexDatabase();
    const notices: string[] = [];
    const sched = new SyncScheduler(
      testContext(db),
      {},
      {
        random: () => 0,
        notify: async (title, body) => {
          notices.push(`${title} | ${body}`);
        },
      },
    );
    const c = flaky();
    sched.register(c);
    await sched.forceSync("svc");
    const before = loadSchedulerState(db, "svc");
    expect(before?.cursor).toBe("c-ok");

    c.failing = true;
    for (let failure = 1; failure <= 11; failure += 1) {
      const from = Date.now();
      await expect(sched.forceSync("svc")).rejects.toThrow("svc list: HTTP 503");
      const row = loadSchedulerState(db, "svc");
      expect(row).toMatchObject({
        status: "backoff",
        cursor: "c-ok",
        last_sync_at: before?.last_sync_at,
        consecutive_failures: failure,
        error_msg: "svc list: HTTP 503",
      });
      expect(row?.next_sync_at).toBeGreaterThanOrEqual(from + INTERVAL_MS);
      expect(row?.next_sync_at).toBeLessThanOrEqual(Date.now() + INTERVAL_MS);
      const health = getConnectorHealth(db, "svc");
      expect(health.state).toBe(failure >= 10 ? "error" : "degraded");
      // The health row names the real next time, not the quick-retry backoff.
      expect(health.backoffUntil?.getTime()).toBe(row?.next_sync_at ?? 0);
    }
    expect(notices).toEqual([
      'Nimbus sync is failing | Service "svc" keeps failing. Nimbus keeps trying.',
    ]);
    expect(sched.getStatus("svc")[0]).toMatchObject({
      status: "backoff",
      lastError: "svc list: HTTP 503",
    });
    const telemetry = db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) n FROM sync_telemetry WHERE error_msg = 'svc list: HTTP 503'",
      )
      .get();
    expect(telemetry?.n).toBe(11);

    c.failing = false;
    await sched.forceSync("svc");
    await sched.stop();
    expect(loadSchedulerState(db, "svc")).toMatchObject({
      status: "ok",
      error_msg: null,
      consecutive_failures: 0,
    });
    expect(getConnectorHealth(db, "svc").state).toBe("healthy");
  });

  test("the scheduler still runs the connector after six failures, and it heals", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(testContext(db), {}, { random: () => 0 });
    const c = flaky(10);
    c.failing = true;
    sched.register(c);
    for (let i = 0; i < 6; i += 1) {
      await expect(sched.forceSync("svc")).rejects.toThrow();
    }
    c.failing = false;
    sched.start();
    for (let i = 0; i < 200 && loadSchedulerState(db, "svc")?.status !== "ok"; i += 1) {
      await sleep(10);
    }
    await sched.stop();
    expect(c.runs).toBeGreaterThan(6);
    expect(loadSchedulerState(db, "svc")?.status).toBe("ok");
  });
});
