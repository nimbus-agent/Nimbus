import { describe, expect, test } from "bun:test";
import { getConnectorHealth, transitionHealth } from "../connectors/health.ts";
import { LocalIndex } from "../index/local-index.ts";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import {
  pauseIfPreflightRefuses,
  preflightRefusal,
  resumeOrPauseForConfinement,
  SyncScheduler,
} from "./scheduler.ts";
import { loadSchedulerState } from "./scheduler-store.ts";
import {
  okSyncable,
  sleep,
  testContext,
  throwingSyncable,
} from "./testing/scheduler.test-helpers.ts";
import type { Syncable, SyncContext, SyncResult } from "./types.ts";

describe("SyncScheduler — error-path + lifecycle branch coverage", () => {
  test("unregister removes the connector and rejects any pending force waiter", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    const sched = new SyncScheduler(ctx);
    sched.register(okSyncable("temp"));
    expect(sched.getStatus("temp")).toHaveLength(1);
    sched.unregister("temp");
    expect(sched.getStatus("temp")).toEqual([]);
    await sched.stop();
  });

  test("register after start triggers an immediate tick", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    let runs = 0;
    const c: Syncable = {
      serviceId: "afterstart",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        runs += 1;
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    };
    const sched = new SyncScheduler(ctx);
    sched.start();
    sched.register(c);
    // The newly-registered connector is due immediately (next_sync_at == now-ish).
    await sleep(120);
    await sched.stop();
    expect(runs).toBeGreaterThanOrEqual(1);
  });

  test("resume() while started triggers a tick", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    let runs = 0;
    const c: Syncable = {
      serviceId: "res",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        runs += 1;
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    };
    const sched = new SyncScheduler(ctx);
    sched.register(c);
    sched.pause("res");
    sched.start();
    await sleep(40);
    expect(runs).toBe(0); // paused → no run
    sched.resume("res"); // started → resume tick → due → runs
    await sleep(120);
    await sched.stop();
    expect(runs).toBeGreaterThanOrEqual(1);
  });

  test("offline scheduler skips connectors and marks them skipped_offline", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    let runs = 0;
    const c: Syncable = {
      serviceId: "off",
      defaultIntervalMs: 10,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        runs += 1;
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    };
    const sched = new SyncScheduler(ctx, {}, { isOnline: async () => false, initialOnline: false });
    sched.register(c);
    sched.start();
    await sleep(120);
    await sched.stop();
    // Offline → the tick early-returns; the connector never runs. `skipped_offline` is a
    // history-only event, so whatever state was there is left alone.
    //
    // Asserted against a SEEDED healthy row. It used to assert on a connector with no row at
    // all, which passed only because `buildSnapshot` hard-coded `healthy` for that case — the
    // F6 defect. That made this test agree with the bug while appearing to test the skip.
    expect(runs).toBe(0);
    expect(getConnectorHealth(db, "off").state).toBe("not_configured");

    transitionHealth(db, "off", { type: "sync_success" });
    transitionHealth(db, "off", { type: "skipped_offline" });
    expect(getConnectorHealth(db, "off").state).toBe("healthy");
  });

  test("scheduled (non-force) failure records backoff and resolves waiters (non-force arm)", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    const sched = new SyncScheduler(ctx, {}, { random: () => 0 });
    sched.register({ ...throwingSyncable("schedfail", new Error("nope")), defaultIntervalMs: 10 });
    sched.start();
    await sleep(150);
    await sched.stop();
    const row = loadSchedulerState(db, "schedfail");
    expect(row?.status).toBe("backoff");
    expect(row?.consecutive_failures).toBeGreaterThanOrEqual(1);
  });

  test("forceSync on a paused connector still runs (paused gate is bypassed for force)", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    let runs = 0;
    const c: Syncable = {
      serviceId: "pausedforce",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        runs += 1;
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    };
    const sched = new SyncScheduler(ctx);
    sched.register(c);
    sched.pause("pausedforce");
    await sched.forceSync("pausedforce");
    await sched.stop();
    expect(runs).toBe(1);
  });

  test("forceSync on an error-status connector still runs (error gate bypassed for force)", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    let runs = 0;
    const c: Syncable = {
      serviceId: "errforce",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        runs += 1;
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    };
    const sched = new SyncScheduler(ctx);
    sched.register(c);
    db.run(`UPDATE scheduler_state SET status = 'error' WHERE service_id = ?`, ["errforce"]);
    await sched.forceSync("errforce");
    await sched.stop();
    expect(runs).toBe(1);
  });

  test("getStatus skips a connector whose scheduler_state row is missing", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    const sched = new SyncScheduler(ctx);
    sched.register(okSyncable("present"));
    sched.register(okSyncable("ghostrow"));
    // Delete one connector's state row; getStatus(all) must skip it (loadState null → continue).
    db.run(`DELETE FROM scheduler_state WHERE service_id = ?`, ["ghostrow"]);
    const all = sched.getStatus();
    expect(all.some((s) => s.serviceId === "present")).toBe(true);
    expect(all.some((s) => s.serviceId === "ghostrow")).toBe(false);
    await sched.stop();
  });

  test("getStatus syncing branch reflects an in-flight connector", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const c: Syncable = {
      serviceId: "slow",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        await gate;
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    };
    const sched = new SyncScheduler(ctx);
    sched.register(c);
    const p = sched.forceSync("slow");
    // Spin until the job is in flight, then assert the syncing status.
    let status = sched.getStatus("slow")[0]?.status;
    for (let i = 0; i < 50 && status !== "syncing"; i += 1) {
      await sleep(5);
      status = sched.getStatus("slow")[0]?.status;
    }
    expect(status).toBe("syncing");
    release?.();
    await p;
    await sched.stop();
  });

  test("a connector with no depth row resolves to full", () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    const sched = new SyncScheduler(ctx);
    sched.register(okSyncable("no-depth-row"));
    const statuses = sched.getStatus("no-depth-row");
    expect(statuses).toHaveLength(1);
    const status = statuses[0];
    expect(status).toBeDefined();
    expect(status!.depth).toBe("full");
  });

  // Closes the gap the shared-template `this.ctx` (always `depth: "full"` in every fixture) can't
  // catch: a forced/scheduled run must receive the connector's OWN persisted depth, not the
  // template's. Regressing `runJob` back to `connector.sync(this.ctx, ...)` would make this fail
  // (captured depth reverts to "full") while every other test in this file — and the `getStatus`
  // depth-shape tests in scheduler-status-shape.test.ts — stays green, because none of them read
  // the depth actually handed to `sync()`.
  test("a forced sync passes the connector's persisted depth, not the shared template's", async () => {
    const db = openMemoryIndexDatabase();
    const idx = new LocalIndex(db);
    const ctx = testContext(db); // depth: "full"
    const sched = new SyncScheduler(ctx);
    let capturedDepth: SyncContext["depth"] | undefined;
    sched.register({
      serviceId: "depth-capture",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(runCtx): Promise<SyncResult> {
        capturedDepth = runCtx.depth;
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    });
    idx.setConnectorDepth("depth-capture", "metadata_only");
    await sched.forceSync("depth-capture");
    await sched.stop();
    expect(capturedDepth).toBe("metadata_only");
  });

  // The regression the test ABOVE structurally cannot catch: it calls
  // `setConnectorDepth` first, which creates the `sync_state` row, so the
  // `INSERT OR IGNORE` inside `transitionHealth()` -> `upsertHealthRow()` is
  // a no-op and its column list is never exercised. A connector whose depth
  // was NEVER set takes the other path: run 1 sees no row at all (
  // `getDepthForService` falls back to "full"), then the success transition
  // CREATES the row — and if that insert omits `depth`, the row inherits
  // V21's stale `DEFAULT 'summary'` and every later run silently indexes at
  // 512 chars with `body_complete` pinned to 0. Only a SECOND run observes
  // it, hence the two forced syncs.
  test("a connector whose depth was never set still syncs at full on the SECOND run", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    const sched = new SyncScheduler(ctx);
    const seenDepths: Array<SyncContext["depth"]> = [];
    sched.register({
      serviceId: "never-configured",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(runCtx): Promise<SyncResult> {
        seenDepths.push(runCtx.depth);
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    });

    await sched.forceSync("never-configured");
    await sched.forceSync("never-configured");
    await sched.forceSync("never-configured");
    await sched.stop();

    expect(seenDepths).toEqual(["full", "full", "full"]);
    const row = db
      .query(`SELECT depth FROM sync_state WHERE connector_id = ?`)
      .get("never-configured") as { depth: string } | null;
    expect(row?.depth).toBe("full");
  });
});

describe("syncDisabled", () => {
  // A demo-rooted gateway's scheduler must never run a job (I41 clause 6, spec § 11.2):
  // `syncDisabled` is the choke point inside the scheduler itself, not `!started` — `forceSync`
  // needs no `start()` and every finished job's `.finally` re-triggers `tick()`.
  function recordingSyncable(serviceId: string): { syncable: Syncable; calls: () => number } {
    let calls = 0;
    const syncable: Syncable = {
      serviceId,
      defaultIntervalMs: 25,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        calls += 1;
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    };
    return { syncable, calls: () => calls };
  }

  test("forceSync rejects with ERR_SYNC_DISABLED and never runs the syncable", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    const { syncable: fake, calls: fakeSyncCalls } = recordingSyncable("demo-svc");
    const scheduler = new SyncScheduler(ctx, undefined, { syncDisabled: true });
    scheduler.register(fake);
    await expect(scheduler.forceSync(fake.serviceId)).rejects.toThrow("ERR_SYNC_DISABLED");
    expect(fakeSyncCalls()).toBe(0);
  });

  test("register writes no scheduler state and start() schedules nothing", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    const { syncable: fake, calls: fakeSyncCalls } = recordingSyncable("demo-svc");
    const scheduler = new SyncScheduler(ctx, undefined, { syncDisabled: true });
    scheduler.register(fake);
    scheduler.start();
    await sleep(80); // > 3 of the 25 ms tick intervals
    expect(fakeSyncCalls()).toBe(0);
    expect(scheduler.getStatus()).toEqual([]);
    await scheduler.stop();
  });

  test("without the option, behaviour is unchanged (negative control)", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    const { syncable: fake, calls: fakeSyncCalls } = recordingSyncable("demo-svc");
    const scheduler = new SyncScheduler(ctx, undefined, {});
    scheduler.register(fake);
    await scheduler.forceSync(fake.serviceId);
    expect(fakeSyncCalls()).toBe(1);
    await scheduler.stop();
  });
});

describe("pauseIfPreflightRefuses / resumeOrPauseForConfinement", () => {
  function fakeScheduler(syncable: { preflight?: () => string | null } | undefined): {
    calls: string[];
    s: {
      syncableFor(id: string): { preflight?: () => string | null } | undefined;
      pause(id: string, reason?: string): void;
      resume(id: string): void;
    };
  } {
    const calls: string[] = [];
    return {
      calls,
      s: {
        syncableFor: () => syncable,
        pause: (id, reason) => calls.push(`pause ${id}: ${reason ?? "(none)"}`),
        resume: (id) => calls.push(`resume ${id}`),
      },
    };
  }

  test("nothing registered under the id is no refusal: resume, and no pause", () => {
    const f = fakeScheduler(undefined);
    expect(pauseIfPreflightRefuses(f.s, "svc")).toBe(false);
    expect(f.calls).toEqual([]);
    resumeOrPauseForConfinement(f.s, "svc");
    expect(f.calls).toEqual(["resume svc"]);
  });

  test("a syncable without a preflight, or one that passes, resumes", () => {
    for (const syncable of [{}, { preflight: () => null }]) {
      const f = fakeScheduler(syncable);
      resumeOrPauseForConfinement(f.s, "svc");
      expect(f.calls).toEqual(["resume svc"]);
    }
  });

  test("a refusal pauses with it verbatim and never resumes", () => {
    const REASON = "sandbox cannot confine this extension: no helper";
    const syncable = { preflight: () => REASON };
    const f = fakeScheduler(syncable);
    expect(pauseIfPreflightRefuses(f.s, "svc")).toBe(true);
    expect(f.calls).toEqual([`pause svc: ${REASON}`]);
    const g = fakeScheduler(syncable);
    resumeOrPauseForConfinement(g.s, "svc");
    expect(g.calls).toEqual([`pause svc: ${REASON}`]);
    // The same text the scheduler's due run records.
    expect(preflightRefusal(syncable)).toBe(REASON);
  });

  test("a throwing preflight pauses with `preflight failed: …` (fail closed)", () => {
    const f = fakeScheduler({
      preflight: () => {
        throw new Error("grant vanished");
      },
    });
    resumeOrPauseForConfinement(f.s, "svc");
    expect(f.calls).toEqual(["pause svc: preflight failed: grant vanished"]);
  });
});
