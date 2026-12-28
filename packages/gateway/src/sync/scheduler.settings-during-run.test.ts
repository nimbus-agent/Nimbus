import { describe, expect, test } from "bun:test";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { SyncScheduler } from "./scheduler.ts";
import { loadSchedulerState } from "./scheduler-store.ts";
import { testContext } from "./testing/scheduler.test-helpers.ts";
import { RateLimitError, type SyncResult, syncNoopResult } from "./types.ts";

describe("SyncScheduler — the owner's settings changed during a run", () => {
  const outcomes: Array<[string, () => SyncResult]> = [
    ["succeeds", () => syncNoopResult("c1", performance.now())],
    [
      "is rate-limited",
      () => {
        throw new RateLimitError(new Date(Date.now() + 60_000), "slow down");
      },
    ],
    [
      "fails",
      () => {
        throw new Error("boom");
      },
    ],
  ];

  for (const [name, finish] of outcomes) {
    test(`a pause and a new interval stay when the run ${name}`, async () => {
      const db = openMemoryIndexDatabase();
      const sched = new SyncScheduler(testContext(db));
      let release = (): void => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = (): void => {};
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      sched.register({
        serviceId: "svc",
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync(): Promise<SyncResult> {
          entered();
          await gate;
          return finish();
        },
      });
      const run = sched.forceSync("svc").catch(() => undefined);
      await started;
      sched.pause("svc");
      sched.setInterval("svc", 3_600_000);
      release();
      await run;

      const row = loadSchedulerState(db, "svc");
      expect(row?.paused).toBe(1);
      expect(row?.interval_ms).toBe(3_600_000);
      if (name === "succeeds") {
        expect((row?.next_sync_at ?? 0) - Date.now()).toBeGreaterThan(3_000_000);
      }
      await sched.stop();
    });
  }

  test("a resume during a run stays", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(testContext(db));
    let resumeNow = (): void => {};
    sched.register({
      serviceId: "svc",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        resumeNow();
        return syncNoopResult("c1", performance.now());
      },
    });
    sched.pause("svc");
    resumeNow = () => sched.resume("svc");
    await sched.forceSync("svc");

    expect(loadSchedulerState(db, "svc")?.paused).toBe(0);
    await sched.stop();
  });
});
