import { describe, expect, test } from "bun:test";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { SyncScheduler } from "./scheduler.ts";
import { loadSchedulerState } from "./scheduler-store.ts";
import { testContext } from "./testing/scheduler.test-helpers.ts";
import type { Syncable } from "./types.ts";

function failing(err: Error): Syncable {
  return {
    serviceId: "svc",
    defaultIntervalMs: 3_600_000,
    initialSyncDepthDays: 30,
    sync: () => Promise.reject(err),
  };
}

async function failTimes(err: Error, times: number) {
  const db = openMemoryIndexDatabase();
  const notices: string[] = [];
  const sched = new SyncScheduler(
    testContext(db),
    {},
    {
      random: () => 0,
      notify: async (title) => {
        notices.push(title);
      },
    },
  );
  sched.register(failing(err));
  for (let i = 0; i < times; i += 1) {
    await expect(sched.forceSync("svc")).rejects.toThrow(err.message);
  }
  await sched.stop();
  return { row: loadSchedulerState(db, "svc"), notices };
}

describe("a run refused because the index was locked", () => {
  test("never stops the connector, however often it happens", async () => {
    const locked = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY_SNAPSHOT" });
    const from = Date.now();
    const { row, notices } = await failTimes(locked, 7);
    expect(row).toMatchObject({ status: "backoff", consecutive_failures: 7 });
    expect(row?.next_sync_at).toBeGreaterThan(from);
    expect(notices).toEqual([]);
  });

  test("any other error still stops it at the fifth failure", async () => {
    const { row, notices } = await failTimes(new Error("boom"), 5);
    expect(row).toMatchObject({ status: "error", next_sync_at: null });
    expect(notices).toEqual(["Nimbus sync failed"]);
  });
});
