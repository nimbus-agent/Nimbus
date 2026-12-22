/**
 * Coverage for the `SyncScheduler` gates `scheduler.test.ts` does not reach: the dispatch gate for a
 * job that is already QUEUED when its connector's state changes, the force path's edge cases, the
 * connectivity recheck timer, and the double-check `runJob` makes before running anything.
 *
 * Every test injects `isOnline` — the default probe is a real DNS lookup — and waits on events
 * (deferreds resolved by the fixture) rather than on wall-clock sleeps. `within` only bounds a wait
 * so a regression fails in two seconds instead of hanging to the runner's timeout.
 */
import type { Database } from "bun:sqlite";
import { describe, expect, jest, test } from "bun:test";
import {
  getConnectorHealth,
  getConnectorHealthHistory,
  transitionHealth,
} from "../connectors/health.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { SyncScheduler } from "./scheduler.ts";
import { setPaused } from "./scheduler-store.ts";
import {
  ctxFor,
  deferred,
  macrotask,
  OK,
  online,
  probe,
  within,
} from "./testing/scheduler.coverage.test-helpers.ts";
import type { SyncResult } from "./types.ts";
import { UnauthenticatedError } from "./types.ts";

/** Drains the microtask queue without touching timers — safe while fake timers are installed. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    await Promise.resolve();
  }
}

function telemetryBytes(db: Database, service: string): Array<number | null> {
  return (
    db
      .query(`SELECT bytes_transferred FROM sync_telemetry WHERE service = ? ORDER BY id`)
      .all(service) as Array<{ bytes_transferred: number | null }>
  ).map((r) => r.bytes_transferred);
}

describe("SyncScheduler — public readers", () => {
  test("syncableFor returns this scheduler's own registered connector, undefined otherwise", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online });
    const a = probe("alpha");
    sched.register(a.syncable);
    expect(sched.syncableFor("alpha")).toBe(a.syncable);
    expect(sched.syncableFor("beta")).toBeUndefined();
    sched.unregister("alpha");
    expect(sched.syncableFor("alpha")).toBeUndefined();
    await sched.stop();
    db.close();
  });

  test("syncContextFor binds the runtime's resolveServiceId and scheduleItemEmbedding", async () => {
    const db = openMemoryIndexDatabase();
    const resolved: string[] = [];
    const scheduled: string[] = [];
    const sched = new SyncScheduler(
      ctxFor(db, {
        resolveServiceId: (item) => {
          resolved.push(`${item.service}/${item.type}`);
          return { kind: "unknown" };
        },
        scheduleItemEmbedding: (itemId) => {
          scheduled.push(itemId);
        },
      }),
      {},
      { isOnline: online },
    );
    const ctx = sched.syncContextFor("pagerduty");
    // An `incident` is one of the two graph types that consult resolveServiceId.
    ctx.upsertItem({
      service: "pagerduty",
      type: "incident",
      externalId: "P1",
      title: "Checkout is down",
      modifiedAt: 1_700_000_000_000,
      syncedAt: 1_700_000_000_000,
      metadata: {},
    });
    expect(resolved).toEqual(["pagerduty/incident"]);
    expect(scheduled).toEqual(["pagerduty:P1"]);
    await sched.stop();
    db.close();
  });

  test("getStatus reports a rate-limited connector's retry instant", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online });
    sched.register(probe("limited").syncable);
    sched.register(probe("fine").syncable);
    const retryAt = new Date(Date.UTC(2031, 0, 2, 3, 4, 5));
    transitionHealth(db, "limited", { type: "rate_limited", retryAfter: retryAt });
    transitionHealth(db, "fine", { type: "sync_success" });

    const [limited] = sched.getStatus("limited");
    expect(limited?.healthState).toBe("rate_limited");
    expect(limited?.healthRetryAfterMs).toBe(retryAt.getTime());
    const [fine] = sched.getStatus("fine");
    expect(fine?.healthState).toBe("healthy");
    expect(fine?.healthRetryAfterMs).toBeNull();
    await sched.stop();
    db.close();
  });
});

describe("SyncScheduler — run outcomes", () => {
  test("catchUpOnRestart runs an overdue connector at start instead of pushing it back", async () => {
    const db = openMemoryIndexDatabase();
    const overdue = probe("overdue");
    const sched = new SyncScheduler(ctxFor(db), { catchUpOnRestart: true }, { isOnline: online });
    sched.register(overdue.syncable);
    const tenMinutesAgo = Date.now() - 10 * 60_000;
    db.run(`UPDATE scheduler_state SET next_sync_at = ? WHERE service_id = ?`, [
      tenMinutesAgo,
      "overdue",
    ]);
    sched.start();
    await within(overdue.entered, "the overdue connector to run on start");
    await sched.stop();
    expect(overdue.calls()).toBe(1);
    db.close();
  });

  test("without catch-up, a connector only just overdue (inside the startup slack) still runs at start", async () => {
    const db = openMemoryIndexDatabase();
    const barely = probe("barely");
    const sched = new SyncScheduler(ctxFor(db), { catchUpOnRestart: false }, { isOnline: online });
    sched.register(barely.syncable);
    // 1 ms overdue — strictly before start()'s clock, and 249 ms inside the 250 ms slack — so the
    // restart pass re-arms it for NOW rather than a full interval out.
    db.run(`UPDATE scheduler_state SET next_sync_at = ? WHERE service_id = ?`, [
      Date.now() - 1,
      "barely",
    ]);
    sched.start();
    await within(barely.entered, "the barely-overdue connector to run on start");
    await sched.stop();
    expect(barely.calls()).toBe(1);
    db.close();
  });

  test("a non-Error, non-string throw is reported in its string form", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online, random: () => 0 });
    sched.register(
      probe("numeric", async () => {
        throw 42;
      }).syncable,
    );
    await expect(within(sched.forceSync("numeric"), "the failing run")).rejects.toThrow(/^42$/);
    expect(sched.getStatus("numeric")[0]?.lastError).toBe("42");
    await sched.stop();
    db.close();
  });

  test("bytesTransferred is floored into telemetry; a non-finite value is recorded as null", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online });
    const results: SyncResult[] = [
      { ...OK, bytesTransferred: 1234.9 },
      { ...OK, bytesTransferred: Number.POSITIVE_INFINITY },
      { ...OK, bytesTransferred: Number.NaN },
      OK,
    ];
    sched.register(probe("bytes", async (call) => results[call - 1] ?? OK).syncable);
    for (let i = 0; i < results.length; i += 1) {
      await within(sched.forceSync("bytes"), `run ${i + 1}`);
    }
    expect(telemetryBytes(db, "bytes")).toEqual([1234, null, null, null]);
    await sched.stop();
    db.close();
  });

  test("a scheduled UnauthenticatedError notifies and marks the connector unauthenticated", async () => {
    const db = openMemoryIndexDatabase();
    const notified = deferred<{ title: string; body: string }>();
    const sched = new SyncScheduler(
      ctxFor(db),
      {},
      {
        isOnline: online,
        notify: async (title, body) => {
          notified.resolve({ title, body });
        },
      },
    );
    const authFail = probe("authfail", async () => {
      throw new UnauthenticatedError();
    });
    sched.register(authFail.syncable);
    sched.start();
    const { title, body } = await within(notified.promise, "the lost-auth notification");
    await sched.stop();
    expect(title).toBe("Nimbus connector lost authentication");
    expect(body).toBe(
      "authfail connector lost authentication. Run: nimbus connector auth authfail",
    );
    expect(getConnectorHealth(db, "authfail").state).toBe("unauthenticated");
    // An auth loss is not a sync failure: no backoff is recorded against the connector.
    expect(sched.getStatus("authfail")[0]?.consecutiveFailures).toBe(0);
    expect(authFail.calls()).toBe(1);
    db.close();
  });
});

describe("SyncScheduler — connectivity", () => {
  test("an offline probe records a skip for a runnable connector, never for a paused or errored one", async () => {
    const db = openMemoryIndexDatabase();
    const probed = deferred();
    const sched = new SyncScheduler(
      ctxFor(db),
      {},
      {
        initialOnline: false,
        isOnline: async () => {
          probed.resolve();
          return false;
        },
      },
    );
    for (const id of ["runnable", "paused", "errored"]) {
      sched.register(probe(id).syncable);
    }
    transitionHealth(db, "runnable", { type: "sync_success" });
    sched.pause("paused");
    transitionHealth(db, "errored", { type: "persistent_error", error: "gave up" });
    sched.start();
    await within(probed.promise, "the connectivity probe");
    await macrotask();
    await sched.stop();

    const skips = (id: string) =>
      getConnectorHealthHistory(db, id).filter((h) => h.reason === "skipped (offline)").length;
    expect(skips("runnable")).toBe(1);
    expect(skips("paused")).toBe(0);
    expect(skips("errored")).toBe(0);
    expect(getConnectorHealth(db, "paused").state).toBe("paused");
    expect(getConnectorHealth(db, "errored").state).toBe("error");
    db.close();
  });

  test("a probe that comes back online only after stop() starts no run", async () => {
    const db = openMemoryIndexDatabase();
    const answer = deferred<boolean>();
    const probed = deferred();
    const sched = new SyncScheduler(
      ctxFor(db),
      {},
      {
        // Start offline so start()'s own synchronous tick queues nothing; the probe decides.
        initialOnline: false,
        isOnline: () => {
          probed.resolve();
          return answer.promise;
        },
      },
    );
    const due = probe("due");
    sched.register(due.syncable);
    sched.start();
    await within(probed.promise, "the start-up probe");
    await sched.stop();
    answer.resolve(true);
    await macrotask();
    await macrotask();
    expect(due.calls()).toBe(0);
    expect(sched.getStatus("due")[0]?.status).toBe("ok");
    db.close();
  });

  test("going offline arms a 30 s recheck that re-probes and runs the connector it skipped", async () => {
    const db = openMemoryIndexDatabase();
    let networkUp = false;
    let probes = 0;
    const sched = new SyncScheduler(
      ctxFor(db),
      {},
      {
        initialOnline: false,
        isOnline: async () => {
          probes += 1;
          return networkUp;
        },
      },
    );
    const net = probe("net");
    sched.register(net.syncable);
    jest.useFakeTimers();
    try {
      sched.start();
      await flushMicrotasks();
      expect(probes).toBe(1);
      expect(net.calls()).toBe(0);

      networkUp = true;
      // The 25 ms tick keeps firing meanwhile, but only the recheck probes the network.
      jest.advanceTimersByTime(29_999);
      await flushMicrotasks();
      expect(probes).toBe(1);
      expect(net.calls()).toBe(0);

      jest.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(probes).toBe(2);
      expect(net.calls()).toBe(1);
      // `stop()` drains on a 10 ms poll, which fake timers would never fire: prove nothing is in flight.
      expect(sched.getStatus("net")[0]?.status).toBe("ok");
      await sched.stop();
    } finally {
      jest.useRealTimers();
    }
    db.close();
  });
});

describe("getStatus: the pause reason", () => {
  test("a pause with a stated reason wins over a stale sync error", async () => {
    const db = openMemoryIndexDatabase();
    // `readwise` is a real manifest id: seed its credential so the failing run is not skipped.
    const vault = createMemoryVault();
    await vault.set("readwise.token", "t");
    const sched = new SyncScheduler(
      ctxFor(db, { vault }),
      {},
      { isOnline: online, random: () => 0 },
    );
    sched.register(
      probe("readwise", async () => {
        throw new Error("old sync failure");
      }).syncable,
    );
    await expect(within(sched.forceSync("readwise"), "the failing run")).rejects.toThrow();
    expect(sched.getStatus("readwise")[0]?.lastError).toBe("old sync failure");
    setPaused(db, "readwise", true);
    transitionHealth(db, "readwise", { type: "paused", reason: "moving to a signed extension" });
    const status = sched.getStatus("readwise")[0];
    expect(status?.status).toBe("paused");
    expect(status?.lastError).toBe("moving to a signed extension");
    await sched.stop();
    db.close();
  });

  test("a pause with no stated reason keeps the sync error", async () => {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online, random: () => 0 });
    sched.register(
      probe("plain", async () => {
        throw new Error("old sync failure");
      }).syncable,
    );
    await expect(within(sched.forceSync("plain"), "the failing run")).rejects.toThrow();
    setPaused(db, "plain", true);
    transitionHealth(db, "plain", { type: "paused" });
    expect(sched.getStatus("plain")[0]?.lastError).toBe("old sync failure");
    await sched.stop();
    db.close();
  });
});
