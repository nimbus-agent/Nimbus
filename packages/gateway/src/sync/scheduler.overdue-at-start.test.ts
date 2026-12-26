// What `start()` does with a sync whose time passed while the gateway was not running.
import { expect, test } from "bun:test";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { STARTUP_OVERDUE_MAX_WAIT_MS as MAX_WAIT } from "./scheduler/startup-due.ts";
import { SyncScheduler } from "./scheduler.ts";
import { ctxFor, online, probe } from "./testing/scheduler.coverage.test-helpers.ts";

const HOUR = 60 * 60 * 1000;

/** Starts a scheduler over a connector last due `overdueMs` ago; returns how long from now it waits. */
async function waitAfterStart(intervalMs: number, overdueMs: number, starts = 1): Promise<number> {
  const db = openMemoryIndexDatabase();
  const p = probe("svc");
  const now = Date.now();
  let next = now - overdueMs;
  for (let i = 0; i < starts; i += 1) {
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online });
    sched.register(p.syncable);
    db.run(
      "UPDATE scheduler_state SET interval_ms = ?, next_sync_at = ? WHERE service_id = 'svc'",
      [intervalMs, next],
    );
    sched.start();
    await sched.stop();
    next = (
      db.query("SELECT next_sync_at AS n FROM scheduler_state WHERE service_id = 'svc'").get() as {
        n: number;
      }
    ).n;
  }
  expect(p.calls()).toBe(0);
  db.close();
  return next - now;
}

test("a daily sync that is ten days late runs within five minutes, not a day later", async () => {
  const wait = await waitAfterStart(24 * HOUR, 10 * 24 * HOUR);
  expect(wait).toBeGreaterThanOrEqual(MAX_WAIT);
  expect(wait).toBeLessThan(MAX_WAIT + 30_000);
});

test("a sync with a short interval waits no longer than that interval", async () => {
  const wait = await waitAfterStart(2 * 60_000, HOUR);
  expect(wait).toBeGreaterThanOrEqual(2 * 60_000);
  expect(wait).toBeLessThan(2 * 60_000 + 30_000);
});

test("a second start inside the wait does not push the sync back again", async () => {
  const once = await waitAfterStart(24 * HOUR, 10 * 24 * HOUR);
  const twice = await waitAfterStart(24 * HOUR, 10 * 24 * HOUR, 2);
  expect(Math.abs(twice - once)).toBeLessThan(30_000);
});

test("a sync that is not due yet keeps its time", async () => {
  expect(await waitAfterStart(24 * HOUR, -3 * HOUR)).toBe(3 * HOUR);
});
