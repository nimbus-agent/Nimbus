import { describe, expect, test } from "bun:test";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { SyncScheduler } from "./scheduler.ts";
import {
  ctxFor,
  deferred,
  macrotask,
  OK,
  online,
  probe,
  settleSnapshot,
  within,
} from "./testing/scheduler.coverage.test-helpers.ts";
import type { Syncable, SyncResult } from "./types.ts";

describe("SyncScheduler — forceSync edge cases", () => {
  test("a full force during an in-flight run starts from an empty cursor", async () => {
    const db = openMemoryIndexDatabase();
    const gate = deferred();
    const entered = deferred();
    const cursors: Array<string | null> = [];
    const svc: Syncable = {
      serviceId: "full",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(_ctx, cursor): Promise<SyncResult> {
        cursors.push(cursor);
        if (cursors.length === 1) {
          entered.resolve();
          await gate.promise;
        }
        // Every run leaves cursor X behind; the in-flight one writes it AFTER the request.
        return { ...OK, cursor: "X" };
      },
    };
    const sched = new SyncScheduler(ctxFor(db), { catchUpOnRestart: true }, { isOnline: online });
    sched.register(svc);
    sched.start();
    await within(entered.promise, "the scheduled run to start");

    const forced = sched.forceSync("full", { full: true });
    gate.resolve();
    await within(forced, "the full force request");
    expect(cursors).toEqual([null, null]);
    await sched.stop();
    db.close();
  });

  test("a history floor armed during an in-flight run survives that run and reaches the forced run", async () => {
    // `index.rebody --since` arms the floor and then forces a run. A run already in flight read no
    // floor when it started, so its success must not consume the one armed after it: the forced
    // run would then cold-start from the connector's own 30-day floor and `--since` would be lost.
    const db = openMemoryIndexDatabase();
    const gate = deferred();
    const entered = deferred();
    const floors: Array<number | undefined> = [];
    const cursors: Array<string | null> = [];
    const svc: Syncable = {
      serviceId: "floor-race",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(ctx, cursor): Promise<SyncResult> {
        floors.push(ctx.historyFloorMs);
        cursors.push(cursor);
        if (floors.length === 1) {
          entered.resolve();
          await gate.promise;
        }
        return { ...OK, cursor: "X" };
      },
    };
    const sched = new SyncScheduler(ctxFor(db), { catchUpOnRestart: true }, { isOnline: online });
    sched.register(svc);
    sched.start();
    await within(entered.promise, "the scheduled run to start");

    const floorMs = Date.now() - 400 * 86_400_000;
    sched.setHistoryFloor("floor-race", floorMs);
    const forced = sched.forceSync("floor-race", { full: true });
    gate.resolve();
    await within(forced, "the full force request");
    expect(floors).toEqual([undefined, floorMs]);
    expect(cursors).toEqual([null, null]);
    await sched.stop();
    db.close();
  });

  test("a full force whose cursor clear fails rejects instead of hanging", async () => {
    const db = openMemoryIndexDatabase();
    const gate = deferred();
    const entered = deferred();
    let calls = 0;
    const svc: Syncable = {
      serviceId: "clearfail",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        calls += 1;
        if (calls === 1) {
          entered.resolve();
          await gate.promise;
        }
        return { ...OK, cursor: "X" };
      },
    };
    const sched = new SyncScheduler(ctxFor(db), { catchUpOnRestart: true }, { isOnline: online });
    sched.register(svc);
    sched.start();
    await within(entered.promise, "the scheduled run to start");
    // Only the full force's `cursor = NULL` write fails (as SQLITE_FULL would); the in-flight
    // run's own cursor write ("X") still succeeds.
    db.run(
      "CREATE TRIGGER fail_cursor_clear BEFORE UPDATE OF cursor ON scheduler_state WHEN NEW.cursor IS NULL BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );

    const forced = sched.forceSync("clearfail", { full: true });
    gate.resolve();
    const outcome = await within(
      forced.then(
        () => "resolved",
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      ),
      "the full force request to settle",
    );
    expect(outcome).toContain("disk full");
    expect(calls).toBe(1);
    await sched.stop();
    db.close();
  });

  /** A syncable whose page N returns cursor `pN`; page 1 waits on `gate`. Records each cursor. */
  function pagingSyncable(
    serviceId: string,
    gate: Promise<void>,
    hasMore: (page: number) => boolean,
  ): { syncable: Syncable; cursors: Array<string | null>; entered: Promise<void> } {
    const cursors: Array<string | null> = [];
    const entered = deferred();
    return {
      cursors,
      entered: entered.promise,
      syncable: {
        serviceId,
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync(_ctx, cursor): Promise<SyncResult> {
          cursors.push(cursor);
          const page = cursors.length;
          if (page === 1) {
            entered.resolve();
            await gate;
          }
          return { ...OK, cursor: `p${page}`, hasMore: hasMore(page) };
        },
      },
    };
  }

  test("a force request during a paginating run is served next, not after the continuation chain", async () => {
    const db = openMemoryIndexDatabase();
    const gate = deferred();
    // More pages every time, up to a bound that keeps a regression finite.
    const svc = pagingSyncable("pages", gate.promise, (page) => page < 6);
    const sched = new SyncScheduler(ctxFor(db), { catchUpOnRestart: true }, { isOnline: online });
    sched.register(svc.syncable);
    sched.start();
    await within(svc.entered, "the scheduled first page to start");

    const forced = sched.forceSync("pages").then(() => [...svc.cursors]);
    gate.resolve();
    // The forced run is the very next one and resumes from the cursor page 1 persisted.
    expect(await within(forced, "the force request")).toEqual([null, "p1"]);
    await sched.stop();
    db.close();
  });

  test("a plain then a full force request during one in-flight run share one follow-up run from an empty cursor", async () => {
    const db = openMemoryIndexDatabase();
    const gate = deferred();
    const svc = pagingSyncable("mixed", gate.promise, () => false);
    const sched = new SyncScheduler(ctxFor(db), { catchUpOnRestart: true }, { isOnline: online });
    sched.register(svc.syncable);
    sched.start();
    await within(svc.entered, "the scheduled run to start");

    const plain = sched.forceSync("mixed").then(() => [...svc.cursors]);
    const full = sched.forceSync("mixed", { full: true }).then(() => [...svc.cursors]);
    gate.resolve();
    const [a, b] = await within(Promise.all([plain, full]), "both force requests");
    expect(a).toEqual([null, null]);
    expect(b).toEqual([null, null]);
    await macrotask();
    expect(svc.cursors).toHaveLength(2);
    await sched.stop();
    db.close();
  });

  test("stop rejects a queued force request with 'Scheduler stopped' and lets the running one finish", async () => {
    const db = openMemoryIndexDatabase();
    const gate = deferred();
    const svc = probe("halt", async (call) => {
      if (call === 1) await gate.promise;
      return OK;
    });
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online });
    sched.register(svc.syncable);

    const running = settleSnapshot(sched.forceSync("halt"), svc.calls);
    await within(svc.entered, "the forced run to start");
    const queued = settleSnapshot(sched.forceSync("halt"), svc.calls);
    const stopped = sched.stop();
    expect(await within(queued, "stop to reject the queued request")).toEqual({
      calls: 1,
      outcome: "Scheduler stopped",
    });
    gate.resolve();
    expect(await within(running, "the running request")).toEqual({
      calls: 1,
      outcome: "resolved",
    });
    await within(stopped, "stop to drain");
    expect(svc.calls()).toBe(1);
    db.close();
  });

  test("a force request after stop rejects at once with 'Scheduler stopped'", async () => {
    const db = openMemoryIndexDatabase();
    const svc = probe("after");
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online });
    sched.register(svc.syncable);
    await sched.stop();
    await expect(within(sched.forceSync("after"), "the force request")).rejects.toThrow(
      "Scheduler stopped",
    );
    expect(svc.calls()).toBe(0);
    db.close();
  });
});
