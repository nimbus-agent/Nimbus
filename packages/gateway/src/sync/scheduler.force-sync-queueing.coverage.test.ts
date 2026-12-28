import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { SyncScheduler } from "./scheduler.ts";
import {
  ctxFor,
  deferred,
  macrotask,
  OK,
  online,
  type Probe,
  probe,
  settleSnapshot,
  within,
} from "./testing/scheduler.coverage.test-helpers.ts";

describe("SyncScheduler — forceSync edge cases", () => {
  test("a force request for a service already in flight re-runs it after, never concurrently", async () => {
    const db = openMemoryIndexDatabase();
    let active = 0;
    let maxActive = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const secondRun = deferred();
    const secondGate = deferred();
    const dup = probe("dup", async (call) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (call === 1) {
          await firstGate;
        } else {
          secondRun.resolve();
          await secondGate.promise;
        }
        return OK;
      } finally {
        active -= 1;
      }
    });
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online });
    sched.register(dup.syncable);

    const first = sched.forceSync("dup");
    await within(dup.entered, "the first run to start");
    const second = sched.forceSync("dup");
    await macrotask();
    expect(dup.calls()).toBe(1);

    let secondSettled = false;
    const secondDone = second.finally(() => {
      secondSettled = true;
    });
    releaseFirst();
    await within(first, "the first force request");
    // The second request arrived while the first run was in flight: that run cannot settle it.
    await within(secondRun.promise, "the queued re-run");
    await macrotask();
    expect(secondSettled).toBe(false);
    secondGate.resolve();
    await within(secondDone, "the second force request");
    await sched.stop();
    expect(dup.calls()).toBe(2);
    expect(maxActive).toBe(1);
    db.close();
  });

  test("a force request for a service with no scheduler state waits until it registers", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online });
    sched.start();
    let settled = false;
    const pending = sched.forceSync("late").then(
      () => {
        settled = true;
      },
      (err: unknown) => {
        settled = true;
        throw err;
      },
    );
    await macrotask();
    expect(settled).toBe(false);

    const late = probe("late");
    sched.register(late.syncable);
    await within(pending, "the force request to be served after registration");
    await sched.stop();
    expect(late.calls()).toBe(1);
    db.close();
  });

  test("a force request for an unregistered service whose state survives rejects", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online });
    const gone = probe("gone");
    sched.register(gone.syncable);
    sched.unregister("gone");
    // `unregister` keeps the scheduler_state row, so the dispatch gate lets the force through and
    // `runJob` is the one that finds nothing to run.
    expect(
      db.query(`SELECT service_id FROM scheduler_state WHERE service_id = ?`).get("gone"),
    ).toEqual({ service_id: "gone" });
    await expect(within(sched.forceSync("gone"), "the force request")).rejects.toThrow(
      "Unknown service",
    );
    expect(gone.calls()).toBe(0);
    await sched.stop();
    db.close();
  });

  /**
   * A scheduler whose first run of `p` is a SCHEDULED one: `catchUpOnRestart` keeps the freshly
   * registered row due now, so `start()` queues and dispatches it with no force request involved.
   */
  function startScheduled(db: Database, p: Probe): SyncScheduler {
    const sched = new SyncScheduler(
      ctxFor(db),
      { catchUpOnRestart: true },
      { isOnline: online, random: () => 0 },
    );
    sched.register(p.syncable);
    sched.start();
    return sched;
  }

  test("a force request made while a scheduled run is in flight settles only after a run that started after it", async () => {
    const db = openMemoryIndexDatabase();
    const gate = deferred();
    const svc = probe("own", async (call) => {
      if (call === 1) await gate.promise;
      return OK;
    });
    const sched = startScheduled(db, svc);
    await within(svc.entered, "the scheduled run to start");

    const forced = settleSnapshot(sched.forceSync("own"), svc.calls);
    gate.resolve();
    // Settled by the follow-up run (call 2), never by the scheduled run it arrived during.
    expect(await within(forced, "the force request")).toEqual({ calls: 2, outcome: "resolved" });
    await sched.stop();
    db.close();
  });

  test("the forced run observes state written after the request", async () => {
    const db = openMemoryIndexDatabase();
    const gate = deferred();
    // Stands in for a credential: whatever the run reads at its entry is what it syncs with.
    let credential = "old";
    const seen: string[] = [];
    const svc = probe("observe", async (call) => {
      seen.push(credential);
      if (call === 1) await gate.promise;
      return OK;
    });
    const sched = startScheduled(db, svc);
    await within(svc.entered, "the scheduled run to start");

    // What the runs had read by the time the request settled.
    const forced = sched.forceSync("observe").then(() => [...seen]);
    credential = "new";
    gate.resolve();
    expect(await within(forced, "the force request")).toEqual(["old", "new"]);
    await sched.stop();
    db.close();
  });

  test("a failing scheduled run does not settle a force request made during it", async () => {
    const db = openMemoryIndexDatabase();
    const gate = deferred();
    const svc = probe("flaky", async (call) => {
      if (call === 1) {
        await gate.promise;
        throw new Error("scheduled run failed");
      }
      return OK;
    });
    const sched = startScheduled(db, svc);
    await within(svc.entered, "the scheduled run to start");

    const forced = settleSnapshot(sched.forceSync("flaky"), svc.calls);
    gate.resolve();
    expect(await within(forced, "the force request")).toEqual({ calls: 2, outcome: "resolved" });
    await sched.stop();
    db.close();
  });

  test("a failing scheduled run does not settle a force request made during it — the follow-up run's failure rejects it", async () => {
    const db = openMemoryIndexDatabase();
    const gate = deferred();
    const svc = probe("flaky2", async (call) => {
      if (call === 1) {
        await gate.promise;
        throw new Error("scheduled run failed");
      }
      throw new Error("forced run failed");
    });
    const sched = startScheduled(db, svc);
    await within(svc.entered, "the scheduled run to start");

    const forced = settleSnapshot(sched.forceSync("flaky2"), svc.calls);
    gate.resolve();
    expect(await within(forced, "the force request")).toEqual({
      calls: 2,
      outcome: "forced run failed",
    });
    await sched.stop();
    db.close();
  });

  test("concurrent force requests during an in-flight run coalesce into one follow-up run", async () => {
    const db = openMemoryIndexDatabase();
    const gate = deferred();
    const svc = probe("many", async (call) => {
      if (call === 1) await gate.promise;
      return OK;
    });
    const sched = startScheduled(db, svc);
    await within(svc.entered, "the scheduled run to start");

    const a = settleSnapshot(sched.forceSync("many"), svc.calls);
    const b = settleSnapshot(sched.forceSync("many"), svc.calls);
    const c = settleSnapshot(sched.forceSync("many"), svc.calls);
    gate.resolve();
    const settled = await within(Promise.all([a, b, c]), "the force requests");
    expect(settled).toEqual([
      { calls: 2, outcome: "resolved" },
      { calls: 2, outcome: "resolved" },
      { calls: 2, outcome: "resolved" },
    ]);
    await macrotask();
    expect(svc.calls()).toBe(2);
    await sched.stop();
    db.close();
  });

  test("unregister rejects both the running job's waiters and a queued follow-up's waiters with 'Connector removed'", async () => {
    const db = openMemoryIndexDatabase();
    const gate = deferred();
    const svc = probe("leaving", async () => {
      await gate.promise;
      return OK;
    });
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online });
    sched.register(svc.syncable);

    const running = settleSnapshot(sched.forceSync("leaving"), svc.calls);
    await within(svc.entered, "the forced run to start");
    const queued = settleSnapshot(sched.forceSync("leaving"), svc.calls);
    sched.unregister("leaving");
    // Both settle at once, before the in-flight run returns.
    expect(await within(Promise.all([running, queued]), "unregister to reject both")).toEqual([
      { calls: 1, outcome: "Connector removed" },
      { calls: 1, outcome: "Connector removed" },
    ]);
    gate.resolve();
    await macrotask();
    expect(svc.calls()).toBe(1);
    await sched.stop();
    db.close();
  });
});
