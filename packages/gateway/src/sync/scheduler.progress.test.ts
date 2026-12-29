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
  within,
} from "./testing/scheduler.coverage.test-helpers.ts";
import { RateLimitError, type SyncResult } from "./types.ts";

function scheduler(maxConcurrentSyncs = 3): SyncScheduler {
  return new SyncScheduler(
    ctxFor(openMemoryIndexDatabase()),
    { maxConcurrentSyncs },
    { isOnline: online },
  );
}

/** A connector whose run `n` ends when `gates[n - 1]` is resolved with its result. */
function gated(id: string, runs: number) {
  const gates = Array.from({ length: runs }, () => deferred<SyncResult>());
  const p = probe(id, async (call) => await (gates[call - 1]?.promise ?? Promise.resolve(OK)));
  return { ...p, gates };
}

describe("SyncScheduler.progress", () => {
  test("a service that neither runs nor waits is absent", () => {
    const sched = scheduler();
    sched.register(probe("a").syncable);
    expect(sched.progress().size).toBe(0);
  });

  test("a run is working, one behind it is queued, and both are gone at the end", async () => {
    const sched = scheduler(1);
    const [a, b] = [gated("a", 1), gated("b", 1)];
    sched.register(a.syncable);
    sched.register(b.syncable);
    sched.enqueueForceSync("a");
    sched.enqueueForceSync("b");
    await within(a.entered, "a");
    expect(sched.progress().get("a")?.phase).toBe("working");
    expect(sched.progress().get("b")).toEqual({ phase: "queued", queuedBehind: 1 });
    a.gates[0]?.resolve(OK);
    await within(b.entered, "b");
    expect([...sched.progress().keys()]).toEqual(["b"]);
    b.gates[0]?.resolve(OK);
    await macrotask();
    expect(sched.progress().size).toBe(0);
    await sched.stop();
  });

  test("the pages of one sync are one progress, a named next time ends it", async () => {
    const sched = scheduler();
    const a = gated("a", 2);
    sched.register(a.syncable);
    sched.enqueueForceSync("a");
    await within(a.entered, "a");
    const started = sched.progress().get("a")?.startedAt;
    a.gates[0]?.resolve({ ...OK, cursor: "2", hasMore: true });
    await macrotask();
    expect(a.calls()).toBe(2);
    expect(sched.progress().get("a")).toMatchObject({ phase: "working", startedAt: started });
    a.gates[1]?.resolve({ ...OK, cursor: "3", hasMore: true, nextSyncAt: Date.now() + 60_000 });
    await macrotask();
    expect(sched.progress().size).toBe(0);
    await sched.stop();
  });

  test("a sync asked for during a run follows it with its own count", async () => {
    const sched = scheduler();
    const a = gated("a", 2);
    sched.register(a.syncable);
    sched.enqueueForceSync("a");
    await within(a.entered, "a");
    sched.enqueueForceSync("a");
    expect(sched.progress().get("a")?.phase).toBe("working");
    a.gates[0]?.resolve(OK);
    await macrotask();
    expect(a.calls()).toBe(2);
    expect(sched.progress().get("a")?.phase).toBe("working");
    a.gates[1]?.resolve(OK);
    await macrotask();
    expect(sched.progress().size).toBe(0);
    await sched.stop();
  });

  test("a failed run leaves nothing behind, and nobody has to catch its error", async () => {
    const sched = scheduler();
    const unhandled: unknown[] = [];
    const seen = (e: unknown): void => void unhandled.push(e);
    process.on("unhandledRejection", seen);
    const bad = probe("bad", async () => {
      throw new RateLimitError(new Date(Date.now() + 60_000));
    });
    const refused = probe("refused");
    sched.register(bad.syncable);
    sched.register({ ...refused.syncable, preflight: () => "cannot run here" });
    try {
      sched.enqueueForceSync("bad");
      sched.enqueueForceSync("refused");
      await within(bad.entered, "bad");
      await macrotask();
      await macrotask();
      expect(sched.progress().size).toBe(0);
      expect(refused.calls()).toBe(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", seen);
      await sched.stop();
    }
  });

  test("a continuation paused while it waits for its turn is gone", async () => {
    const sched = scheduler(1);
    const a = gated("a", 2);
    sched.register(a.syncable);
    sched.enqueueForceSync("a");
    await within(a.entered, "a");
    // Paused during the run: the page after it is queued and may not start.
    sched.pause("a");
    a.gates[0]?.resolve({ ...OK, cursor: "2", hasMore: true });
    await macrotask();
    expect(a.calls()).toBe(1);
    expect(sched.progress().has("a")).toBe(false);
    await sched.stop();
  });

  test("a removed service is gone at once, and its old run cannot bring it back", async () => {
    const sched = scheduler();
    const a = gated("a", 2);
    sched.register(a.syncable);
    sched.enqueueForceSync("a");
    await within(a.entered, "a");
    sched.unregister("a");
    expect(sched.progress().size).toBe(0);
    sched.reinstate("a");
    sched.enqueueForceSync("a");
    // The old run still unwinds: the new request is shown as queued, not as over.
    expect(sched.progress().get("a")?.phase).toBe("queued");
    a.gates[0]?.resolve(OK);
    await macrotask();
    expect(sched.progress().get("a")?.phase).toBe("working");
    a.gates[1]?.resolve(OK);
    await sched.stop();
  });

  test("a stopped scheduler shows nothing and refuses a new request", async () => {
    const sched = scheduler(1);
    const [a, b] = [gated("a", 1), gated("b", 1)];
    sched.register(a.syncable);
    sched.register(b.syncable);
    sched.enqueueForceSync("a");
    sched.enqueueForceSync("b");
    await within(a.entered, "a");
    const stopped = sched.stop();
    expect(sched.progress().size).toBe(0);
    a.gates[0]?.resolve(OK);
    await stopped;
    expect(sched.progress().size).toBe(0);
    expect(() => sched.enqueueForceSync("a")).toThrow("Scheduler stopped");
  });

  test("a targeted fetch is not a sync", () => {
    const sched = scheduler();
    sched.register(probe("a").syncable);
    void sched.syncContextFor("a").countItems("a", "x");
    expect(sched.progress().size).toBe(0);
  });
});
