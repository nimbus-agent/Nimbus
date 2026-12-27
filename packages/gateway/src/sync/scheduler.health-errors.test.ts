import { describe, expect, test } from "bun:test";
import { getConnectorHealth, transitionHealth } from "../connectors/health.ts";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { SyncScheduler } from "./scheduler.ts";
import { loadSchedulerState } from "./scheduler-store.ts";
import { sleep, testContext, throwingSyncable } from "./testing/scheduler.test-helpers.ts";
import { RateLimitError, type Syncable, type SyncResult, UnauthenticatedError } from "./types.ts";

describe("SyncScheduler — error-path + lifecycle branch coverage", () => {
  test("forceSync on a RateLimitError aborts: transitions health to rate_limited and rejects", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    const retryAfter = new Date(Date.now() + 60_000);
    const sched = new SyncScheduler(ctx, {}, { random: () => 0 });
    sched.register(throwingSyncable("rl", new RateLimitError(retryAfter, "slow down")));
    await expect(sched.forceSync("rl")).rejects.toThrow(/slow down/);
    await sched.stop();
    expect(getConnectorHealth(db, "rl").state).toBe("rate_limited");
    // The state row is NOT marked backoff/error — the abort path only records telemetry.
    const row = loadSchedulerState(db, "rl");
    expect(row?.status).not.toBe("error");
  });

  test("a rate limit is the status's next sync and its reason, over an earlier error", async () => {
    const db = openMemoryIndexDatabase();
    const retryAfter = new Date(Date.now() + 3_600_000);
    const sched = new SyncScheduler(testContext(db), {}, { random: () => 0 });
    let thrown: Error = new Error("boom");
    sched.register({
      serviceId: "rl",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      sync: () => Promise.reject(thrown),
    });
    await expect(sched.forceSync("rl")).rejects.toThrow();
    expect(sched.getStatus("rl")[0]?.lastError).not.toBeNull();
    thrown = new RateLimitError(retryAfter, "today's calls are used up");
    await expect(sched.forceSync("rl")).rejects.toThrow("used up");
    expect(sched.getStatus("rl")[0]).toMatchObject({
      healthState: "rate_limited",
      nextSyncAt: retryAfter.getTime(),
      lastError: "today's calls are used up",
    });
    // The bare default says nothing the state does not.
    thrown = new RateLimitError(retryAfter);
    await expect(sched.forceSync("rl")).rejects.toThrow("Rate limited");
    expect(sched.getStatus("rl")[0]?.lastError).toBeNull();
    await sched.stop();
  });

  test("a rate limit gives a service that stopped after repeated failures no next sync", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(testContext(db), {}, { random: () => 0 });
    sched.register(throwingSyncable("rl", new RateLimitError(new Date(Date.now() + 60_000))));
    db.run("UPDATE scheduler_state SET status = 'error', next_sync_at = NULL");
    await expect(sched.forceSync("rl")).rejects.toThrow("Rate limited");
    await sched.stop();
    expect(loadSchedulerState(db, "rl")?.next_sync_at).toBeNull();
  });

  test("forceSync on an UnauthenticatedError aborts: transitions health + notifies + rejects", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    let notifications = 0;
    const sched = new SyncScheduler(
      ctx,
      {},
      {
        random: () => 0,
        notify: async () => {
          notifications += 1;
        },
      },
    );
    sched.register(throwingSyncable("auth", new UnauthenticatedError("token revoked")));
    await expect(sched.forceSync("auth")).rejects.toThrow(/token revoked/);
    await sched.stop();
    expect(getConnectorHealth(db, "auth").state).toBe("unauthenticated");
    expect(notifications).toBe(1);
  });

  test("scheduled (non-force) RateLimitError aborts silently (no force waiter)", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    const sched = new SyncScheduler(ctx, {}, { random: () => 0 });
    // A short interval means the connector is due shortly after start; the scheduled
    // (non-force) job hits the RateLimitError abort arm → health rate_limited.
    sched.register({
      ...throwingSyncable("rl2", new RateLimitError(new Date(Date.now() + 60_000))),
      defaultIntervalMs: 10,
    });
    sched.start();
    await sleep(150);
    await sched.stop();
    expect(getConnectorHealth(db, "rl2").state).toBe("rate_limited");
  });

  /** Succeeds once with cursor "c-ok", then throws `thrown` on every later run. */
  function okThenThrows(serviceId: string, thrown: unknown): Syncable {
    let calls = 0;
    return {
      serviceId,
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        calls += 1;
        if (calls > 1) throw thrown;
        return { cursor: "c-ok", itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    };
  }

  test("a RateLimitError carrying a resume cursor persists it and still reports rate_limited", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    const sched = new SyncScheduler(ctx, {}, { random: () => 0 });
    const retryAfter = new Date(Date.now() + 60_000);
    sched.register(
      okThenThrows("rlc", new RateLimitError(retryAfter, "slow down", { resumeCursor: "c-page2" })),
    );
    await sched.forceSync("rlc");
    const before = loadSchedulerState(db, "rlc");
    await expect(sched.forceSync("rlc")).rejects.toThrow(/slow down/);
    await sched.stop();
    const row = loadSchedulerState(db, "rlc");
    expect(row?.cursor).toBe("c-page2");
    // Nothing else about the row moves: not a success, not a failure strike.
    expect(row?.last_sync_at).toBe(before?.last_sync_at ?? null);
    expect(row?.status).toBe("ok");
    expect(row?.consecutive_failures).toBe(0);
    const health = getConnectorHealth(db, "rlc");
    expect(health.state).toBe("rate_limited");
    expect(health.retryAfter?.getTime()).toBe(retryAfter.getTime());
  });

  test("an UnauthenticatedError carrying a resume cursor persists it, notifies and reports unauthenticated", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    let notifications = 0;
    const sched = new SyncScheduler(
      ctx,
      {},
      {
        random: () => 0,
        notify: async () => {
          notifications += 1;
        },
      },
    );
    sched.register(
      okThenThrows("uac", new UnauthenticatedError("token revoked", { resumeCursor: "c-page2" })),
    );
    await sched.forceSync("uac");
    await expect(sched.forceSync("uac")).rejects.toThrow(/token revoked/);
    await sched.stop();
    expect(loadSchedulerState(db, "uac")?.cursor).toBe("c-page2");
    expect(getConnectorHealth(db, "uac").state).toBe("unauthenticated");
    expect(notifications).toBe(1);
  });

  test("a RateLimitError WITHOUT a resume cursor leaves the stored cursor untouched", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    const sched = new SyncScheduler(ctx, {}, { random: () => 0 });
    sched.register(okThenThrows("rln", new RateLimitError(new Date(Date.now() + 60_000))));
    await sched.forceSync("rln");
    await expect(sched.forceSync("rln")).rejects.toBeInstanceOf(RateLimitError);
    await sched.stop();
    expect(loadSchedulerState(db, "rln")?.cursor).toBe("c-ok");
    expect(getConnectorHealth(db, "rln").state).toBe("rate_limited");
  });

  test("rate_limited connector within its retry window is skipped by the tick health gate", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    let runs = 0;
    const c: Syncable = {
      serviceId: "rlskip",
      defaultIntervalMs: 10,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        runs += 1;
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    };
    const sched = new SyncScheduler(ctx);
    sched.register(c);
    transitionHealth(db, "rlskip", {
      type: "rate_limited",
      retryAfter: new Date(Date.now() + 60_000),
    });
    sched.start();
    await sleep(80);
    await sched.stop();
    expect(runs).toBe(0);
  });

  test("rate_limited connector whose retry window has passed is allowed to dispatch", async () => {
    const db = openMemoryIndexDatabase();
    const ctx = testContext(db);
    let runs = 0;
    const c: Syncable = {
      serviceId: "rlexpired",
      defaultIntervalMs: 10,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        runs += 1;
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    };
    const sched = new SyncScheduler(ctx);
    sched.register(c);
    // retryAfter already in the past → healthGate returns false (not skipped).
    transitionHealth(db, "rlexpired", {
      type: "rate_limited",
      retryAfter: new Date(Date.now() - 1000),
    });
    sched.start();
    await sleep(120);
    await sched.stop();
    expect(runs).toBeGreaterThanOrEqual(1);
  });
});
