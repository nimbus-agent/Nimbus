import { describe, expect, test } from "bun:test";
import os from "node:os";
import pino from "pino";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { SyncScheduler } from "../sync/scheduler.ts";
import { unboundSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { Syncable, SyncResult } from "../sync/types.ts";
import { createMemoryVault } from "../testing/bun-test-support.ts";
import {
  clearedWatermarkWarning,
  dispatchIndexRebodyRpc,
  unregisteredServiceWarning,
} from "./index-rebody-rpc.ts";
import {
  deferred,
  freshCtx,
  schedulerStub,
  seedIncomplete,
} from "./testing/index-rebody-rpc.test-helpers.ts";

describe("dispatchIndexRebodyRpc", () => {
  test("real run with a live syncScheduler that succeeds", async () => {
    const calls: string[] = [];
    const { ctx, db, events } = freshCtx({
      syncScheduler: schedulerStub(async (serviceId: string) => {
        calls.push(serviceId);
      }),
    });
    seedIncomplete(db, "slack", "1");

    const out = await dispatchIndexRebodyRpc("index.rebody", { service: "slack" }, ctx);
    expect(out.kind).toBe("hit");
    await new Promise((r) => setTimeout(r, 50));

    expect(calls).toEqual(["slack"]);
    const done = events.find((e) => e.method === "index.rebodyDone");
    const payload = done?.params as Record<string, unknown> | undefined;
    expect(payload?.["succeeded"]).toBe(1);
    expect(payload?.["failed"]).toBe(0);
    expect(payload?.["failedServices"]).toEqual([]);
    expect(payload?.["warnings"]).toEqual([]);
    expect(payload?.["pendingAfter"]).toEqual({ slack: 1 });
  });

  test("sinceDays arms the connector's cold-start floor BEFORE the forced run", async () => {
    // Ordering is the whole point: the scheduler reads its stored floor while
    // building the run context inside `forceSync`. Setting it afterwards would
    // typecheck, pass a naive "was it called" assertion, and still let the run
    // it was meant to widen go out at the connector's own 30-day floor.
    const order: string[] = [];
    let floorArgs: { serviceId: string; floorMs: number } | undefined;
    const { ctx, db } = freshCtx({
      syncScheduler: schedulerStub(
        async (serviceId: string, opts?: { full?: boolean }) => {
          order.push(`forceSync:${serviceId}${opts?.full === true ? ":full" : ""}`);
        },
        (serviceId, floorMs) => {
          order.push(`setHistoryFloor:${serviceId}`);
          floorArgs = { serviceId, floorMs };
        },
      ),
    });
    seedIncomplete(db, "jira", "1", "issue");

    const before = Date.now();
    await dispatchIndexRebodyRpc("index.rebody", { service: "jira", sinceDays: 365 }, ctx);
    await new Promise((r) => setTimeout(r, 50));

    expect(order).toEqual(["setHistoryFloor:jira", "forceSync:jira:full"]);
    expect(floorArgs?.serviceId).toBe("jira");
    // 365 days back from "now", allowing for the clock moving during the run.
    const expected = before - 365 * 86_400_000;
    expect(floorArgs?.floorMs).toBeGreaterThanOrEqual(expected);
    expect(floorArgs?.floorMs).toBeLessThanOrEqual(expected + 60_000);
  });

  test("omitting sinceDays arms no floor at all", async () => {
    // The floor is an explicit, owner-initiated widening. An unconditional
    // call here would re-walk history on a plain `nimbus index rebody`, which
    // is real API spend nobody asked for.
    let floorCalls = 0;
    const { ctx, db } = freshCtx({
      syncScheduler: schedulerStub(
        async () => undefined,
        () => {
          floorCalls += 1;
        },
      ),
    });
    seedIncomplete(db, "jira", "1", "issue");

    await dispatchIndexRebodyRpc("index.rebody", { service: "jira" }, ctx);
    await new Promise((r) => setTimeout(r, 50));

    expect(floorCalls).toBe(0);
  });

  test("rebody asks the scheduler for a FULL forced run", async () => {
    // Without `full`, a run already in flight when rebody clears the cursor writes its own cursor
    // back after the clear, and the "re-walk" silently resumes from it.
    const calls: Array<{ serviceId: string; opts: { full?: boolean } | undefined }> = [];
    const { ctx, db } = freshCtx({
      syncScheduler: schedulerStub(async (serviceId, opts) => {
        calls.push({ serviceId, opts });
      }),
    });
    seedIncomplete(db, "slack", "1");

    await dispatchIndexRebodyRpc("index.rebody", { service: "slack" }, ctx);
    await new Promise((r) => setTimeout(r, 50));

    expect(calls).toEqual([{ serviceId: "slack", opts: { full: true } }]);
  });

  test("a run in flight when rebody starts cannot make the re-walk incremental or eat --since", async () => {
    // A REAL scheduler: the two races live in it. `user_mcp_local` is not a manifest connector, so
    // its `sync()` runs with an empty Vault.
    const { ctx, db, events } = freshCtx();
    const gate = deferred();
    const entered = deferred();
    const seen: Array<{ cursor: string | null; historyFloorMs: number | undefined }> = [];
    const svc: Syncable = {
      serviceId: "user_mcp_local",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(syncCtx, cursor): Promise<SyncResult> {
        seen.push({ cursor, historyFloorMs: syncCtx.historyFloorMs });
        if (seen.length === 1) {
          entered.resolve();
          await gate.promise;
        }
        // The in-flight run writes cursor X back AFTER rebody cleared it.
        return { cursor: "X", itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    };
    const sched = new SyncScheduler(
      {
        ...unboundSyncCapabilities(),
        db,
        vault: createMemoryVault(),
        logger: pino({ level: "silent" }),
        rateLimiter: new ProviderRateLimiter(),
        sandboxCwd: os.tmpdir(),
        credentialFor: () => ({ credential: "personal" }),
        runTeamList: async () => [],
        depth: "full",
      },
      { catchUpOnRestart: true },
      { isOnline: async () => true },
    );
    sched.register(svc);
    sched.start();
    try {
      await entered.promise;
      seedIncomplete(db, "user_mcp_local", "1");

      const before = Date.now();
      const out = await dispatchIndexRebodyRpc(
        "index.rebody",
        { service: "user_mcp_local", sinceDays: 400 },
        { ...ctx, syncScheduler: sched },
      );
      expect(out.kind).toBe("hit");
      gate.resolve();
      const deadline = Date.now() + 2_000;
      while (
        events.find((e) => e.method === "index.rebodyDone") === undefined &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }

      expect(seen.map((s) => s.cursor)).toEqual([null, null]);
      expect(seen[0]?.historyFloorMs).toBeUndefined();
      const expectedFloor = before - 400 * 86_400_000;
      expect(seen[1]?.historyFloorMs).toBeGreaterThanOrEqual(expectedFloor);
      expect(seen[1]?.historyFloorMs).toBeLessThanOrEqual(expectedFloor + 60_000);
      const done = events.find((e) => e.method === "index.rebodyDone");
      const payload = done?.params as Record<string, unknown> | undefined;
      expect(payload?.["succeeded"]).toBe(1);
    } finally {
      gate.resolve();
      await sched.stop();
    }
  });

  test("real run with a live syncScheduler that throws counts it as failed, not fatal", async () => {
    const { ctx, db, events } = freshCtx({
      syncScheduler: schedulerStub(async () => {
        throw new Error("rate limited");
      }),
    });
    seedIncomplete(db, "jira", "1");

    const out = await dispatchIndexRebodyRpc("index.rebody", { service: "jira" }, ctx);
    expect(out.kind).toBe("hit");
    await new Promise((r) => setTimeout(r, 50));

    const done = events.find((e) => e.method === "index.rebodyDone");
    expect(done).toBeDefined();
    const payload = done?.params as Record<string, unknown> | undefined;
    expect(payload?.["succeeded"]).toBe(0);
    expect(payload?.["failed"]).toBe(1);
    expect(payload?.["failedServices"]).toEqual(["jira"]);
    const warnings = payload?.["warnings"] as string[] | undefined;
    expect(warnings).toHaveLength(1);
    expect(warnings?.[0]).toBe(clearedWatermarkWarning("jira"));
    expect(warnings?.[0]).toMatch(/watermark was already cleared/);
    expect(warnings?.[0]).toMatch(/next scheduled sync/);
    expect(events.find((e) => e.method === "index.rebodyError")).toBeUndefined();
  });

  test("a service no connector is registered for fails without a forced run, instead of waiting forever", async () => {
    // `forceSync` deliberately waits for a service with no scheduler state to register. Rebody's
    // targets come from item rows, which can outlive any registration, so it must not ask.
    const calls: string[] = [];
    const { ctx, db, events } = freshCtx({
      syncScheduler: schedulerStub(
        (serviceId: string) => {
          calls.push(serviceId);
          return new Promise<void>(() => undefined);
        },
        undefined,
        (serviceId) => serviceId !== "orphan",
      ),
    });
    seedIncomplete(db, "orphan", "1");

    const out = await dispatchIndexRebodyRpc("index.rebody", { service: "orphan" }, ctx);
    expect(out.kind).toBe("hit");
    await new Promise((r) => setTimeout(r, 50));

    expect(calls).toEqual([]);
    const done = events.find((e) => e.method === "index.rebodyDone");
    const payload = done?.params as Record<string, unknown> | undefined;
    expect(payload?.["failed"]).toBe(1);
    expect(payload?.["failedServices"]).toEqual(["orphan"]);
    expect(payload?.["warnings"]).toEqual([unregisteredServiceWarning("orphan")]);
  });

  test("cancel aborts a real run before it processes further targets — observably fewer than all 3 targets get forceSync'd", async () => {
    const forceSyncCalls: string[] = [];
    const { ctx, db, events } = freshCtx({
      syncScheduler: schedulerStub(async (serviceId: string) => {
        forceSyncCalls.push(serviceId);
        await new Promise((r) => setTimeout(r, 30));
      }),
    });
    seedIncomplete(db, "a", "1");
    seedIncomplete(db, "b", "1");
    seedIncomplete(db, "c", "1");

    const out = await dispatchIndexRebodyRpc("index.rebody", {}, ctx);
    const hit = (out as { kind: "hit"; value: { jobId: string } }).value;
    // Cancel immediately — before the first in-flight forceSync("a") has resolved, so the loop
    // must never reach "b" or "c".
    const cancelOut = await dispatchIndexRebodyRpc("index.rebodyCancel", { jobId: hit.jobId }, ctx);
    expect((cancelOut as { kind: "hit"; value: { cancelled: boolean } }).value.cancelled).toBe(
      true,
    );
    await new Promise((r) => setTimeout(r, 100));

    // This is the assertion that actually guards cancellation: deleting the `signal.aborted`
    // break in runRebody's loop makes forceSync get called for all 3 targets, whereas the old
    // assertion (only `cancelled === true`) would still pass either way.
    expect(forceSyncCalls.length).toBeLessThan(3);
    expect(forceSyncCalls).toEqual(["a"]);
    const done = events.find((e) => e.method === "index.rebodyDone");
    expect(done).toBeDefined();
    const payload = done?.params as Record<string, unknown> | undefined;
    expect(payload?.["targeted"]).toEqual(["a", "b", "c"]);
    const processed = (payload?.["succeeded"] as number) + (payload?.["failed"] as number);
    expect(processed).toBe(1);
  });
});
