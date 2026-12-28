import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { transitionHealth } from "../connectors/health.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { SyncScheduler } from "./scheduler.ts";
import {
  type SchedulerStateRow,
  SqliteSchedulerStateRepository,
} from "./scheduler-state-repository.ts";
import { loadSchedulerState } from "./scheduler-store.ts";
import {
  ctxFor,
  deferred,
  macrotask,
  OK,
  online,
  probe,
  within,
} from "./testing/scheduler.coverage.test-helpers.ts";
import { type SyncStatus, UnauthenticatedError } from "./types.ts";

describe("SyncScheduler — a job already queued behind a full slot", () => {
  type Hold = {
    name: string;
    block: (db: Database, sched: SyncScheduler, id: string) => void;
    statusWhileHeld: SyncStatus["status"];
    unblock: (db: Database, sched: SyncScheduler, id: string) => void;
  };
  const holds: Hold[] = [
    {
      name: "rate-limited within its retry window",
      block: (db, _s, id) => {
        transitionHealth(db, id, {
          type: "rate_limited",
          retryAfter: new Date(Date.now() + 60_000),
        });
      },
      statusWhileHeld: "ok",
      unblock: (db, _s, id) => {
        transitionHealth(db, id, { type: "sync_success" });
      },
    },
    {
      name: "paused",
      block: (_db, s, id) => {
        s.pause(id);
      },
      statusWhileHeld: "paused",
      unblock: (_db, s, id) => {
        s.resume(id);
      },
    },
    {
      name: "in the error state",
      block: (db, _s, id) => {
        db.run(`UPDATE scheduler_state SET status = 'error' WHERE service_id = ?`, [id]);
      },
      statusWhileHeld: "error",
      unblock: (db, _s, id) => {
        db.run(`UPDATE scheduler_state SET status = 'ok' WHERE service_id = ?`, [id]);
      },
    },
  ];

  // Each variant pins the OUTCOME — the queued job does not run until its hold clears — not which
  // gate enforces it. Only the rate-limit hold is enforced by `canStartJob` alone. A pause is also
  // refused by the `paused` health state, and both a pause and the error state are refused again by
  // `runJob`'s re-check of the state row (pinned on its own further down), so removing just one of
  // those layers leaves these variants green by design.
  for (const hold of holds) {
    test(`does not run while ${hold.name}, and runs once that clears`, async () => {
      const db = openMemoryIndexDatabase();
      let releaseBusy!: () => void;
      const busyGate = new Promise<void>((r) => {
        releaseBusy = r;
      });
      const busyDone = deferred();
      const busy = probe("busy", async () => {
        await busyGate;
        return OK;
      });
      const queued = probe("queued");
      const sched = new SyncScheduler(
        ctxFor(db),
        { maxConcurrentSyncs: 1 },
        {
          isOnline: online,
          onConnectorSyncSuccess: (id) => {
            if (id === "busy") busyDone.resolve();
          },
        },
      );
      sched.register(busy.syncable);
      sched.register(queued.syncable);
      // Both are due: the first tick queues both, `busy` takes the only slot, `queued` waits.
      sched.start();
      await within(busy.entered, "busy to take the slot");

      hold.block(db, sched, "queued");
      releaseBusy();
      await within(busyDone.promise, "busy to finish");
      await macrotask();

      expect(sched.getStatus("busy")[0]?.status).toBe("ok"); // the slot really is free
      expect(queued.calls()).toBe(0);
      expect(sched.getStatus("queued")[0]?.status).toBe(hold.statusWhileHeld);

      hold.unblock(db, sched, "queued");
      await within(queued.entered, "the held job to run once unblocked");
      await sched.stop();
      expect(queued.calls()).toBe(1);
      db.close();
    });
  }
});

/**
 * The real repository plus one injected write that lands on the N-th `loadState` of a service.
 * `canStartJob` reads the state row and `runJob` re-reads it before running anything; nothing in a
 * single JavaScript thread can change the row between the two, so this is the only way to reach
 * the re-check — and the write it injects is a real one, so the run sees a consistent row.
 */
class RacingRepository extends SqliteSchedulerStateRepository {
  private armed: { serviceId: string; onCall: number; write: () => void } | undefined;
  private seen = 0;
  fired = false;

  arm(serviceId: string, onCall: number, write: () => void): void {
    this.armed = { serviceId, onCall, write };
    this.seen = 0;
    this.fired = false;
  }

  override loadState(serviceId: string): SchedulerStateRow | null {
    const a = this.armed;
    if (a !== undefined && a.serviceId === serviceId) {
      this.seen += 1;
      if (this.seen === a.onCall) {
        this.armed = undefined;
        this.fired = true;
        a.write();
      }
    }
    return super.loadState(serviceId);
  }
}

describe("SyncScheduler — state that changes between the dispatch gate and the run", () => {
  test("a forced run whose state row vanished rejects instead of running", async () => {
    const db = openMemoryIndexDatabase();
    const repo = new RacingRepository(db);
    const sched = new SyncScheduler(
      ctxFor(db),
      {},
      { isOnline: online, schedulerStateRepository: repo },
    );
    const victim = probe("victim");
    sched.register(victim.syncable);
    // Read 1 is the dispatch gate, read 2 is runJob's re-check.
    repo.arm("victim", 2, () => {
      db.run(`DELETE FROM scheduler_state WHERE service_id = ?`, ["victim"]);
    });
    // Bounded by `within`: if the re-check regressed, runJob would throw outside its try, the force
    // request would never settle, and bun's own per-test timeout does not reliably fire in that
    // state (measured: the run spun at 100% CPU past it). The bound turns a hung job into a fail.
    await expect(within(sched.forceSync("victim"), "the forced run to settle")).rejects.toThrow(
      "Missing scheduler state",
    );
    expect(repo.fired).toBe(true);
    expect(victim.calls()).toBe(0);
    await sched.stop();
    db.close();
  });

  type Race = {
    name: string;
    write: (db: Database, id: string) => void;
    /** Undo the write; `undefined` when there is nothing to come back to. */
    restore?: (db: Database, sched: SyncScheduler, id: string) => void;
  };
  const races: Race[] = [
    {
      name: "its state row was deleted",
      write: (db, id) => {
        db.run(`DELETE FROM scheduler_state WHERE service_id = ?`, [id]);
      },
    },
    {
      name: "it was paused",
      write: (db, id) => {
        db.run(`UPDATE scheduler_state SET paused = 1 WHERE service_id = ?`, [id]);
      },
      restore: (_db, sched, id) => {
        sched.resume(id);
      },
    },
    {
      name: "it entered the error state",
      write: (db, id) => {
        db.run(`UPDATE scheduler_state SET status = 'error' WHERE service_id = ?`, [id]);
      },
      restore: (db, _sched, id) => {
        db.run(`UPDATE scheduler_state SET status = 'ok' WHERE service_id = ?`, [id]);
      },
    },
  ];

  test("a run that names its own next time is not continued before it, more pages or not", async () => {
    const db = openMemoryIndexDatabase();
    const nextSyncAt = Date.now() + 3_600_000;
    const paced = probe("paced", async () => ({ ...OK, cursor: "p2", hasMore: true, nextSyncAt }));
    const sched = new SyncScheduler(ctxFor(db), {}, { isOnline: online });
    sched.register(paced.syncable);
    sched.start();
    await within(sched.forceSync("paced"), "the forced run");
    const after = paced.calls();
    await new Promise((r) => setTimeout(r, 150));
    expect(paced.calls()).toBe(after);
    await sched.stop();
    expect(loadSchedulerState(db, "paced")).toMatchObject({
      cursor: "p2",
      next_sync_at: nextSyncAt,
    });
  });

  test("a connector removed mid-run records nothing after its run, queues no continuation, and frees its slot", async () => {
    const db = openMemoryIndexDatabase();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const returned = deferred();
    const succeeded: string[] = [];
    const mover = probe("mover", async () => {
      await gate;
      returned.resolve();
      return { ...OK, hasMore: true };
    });
    // One slot: if the withdrawn run leaked it, the re-registered connector below could never run
    // and the final force request would time out.
    const sched = new SyncScheduler(
      ctxFor(db),
      { maxConcurrentSyncs: 1 },
      { isOnline: online, onConnectorSyncSuccess: (id) => void succeeded.push(id) },
    );
    sched.register(mover.syncable);
    const forced = sched.forceSync("mover");
    await within(mover.entered, "the first run to start");
    sched.unregister("mover");
    await expect(within(forced, "unregister to reject the waiting force request")).rejects.toThrow(
      "Connector removed",
    );

    // The run already in flight finishes with more pages. Its connector was withdrawn, so nothing
    // after it is recorded — no telemetry, no state update, no success hook — and no continuation
    // is queued (a removed connector's purged rows must not be written back).
    release();
    await within(returned.promise, "the in-flight run to return");
    await macrotask();
    expect(mover.calls()).toBe(1);
    expect(succeeded).toEqual([]);
    expect(
      db.query(`SELECT COUNT(*) AS c FROM sync_telemetry WHERE service = ?`).get("mover"),
    ).toEqual({ c: 0 });

    const again = probe("mover");
    sched.register(again.syncable);
    await within(sched.forceSync("mover"), "a force request once the slot is free again");
    expect(again.calls()).toBe(1);
    expect(mover.calls()).toBe(1);
    await sched.stop();
    db.close();
  });

  for (const race of races) {
    test(`a scheduled run is dropped when ${race.name} after the gate`, async () => {
      const db = openMemoryIndexDatabase();
      const repo = new RacingRepository(db);
      // catchUpOnRestart keeps start() from reading the row, so read 1 is the gate, read 2 the re-check.
      const sched = new SyncScheduler(
        ctxFor(db),
        { catchUpOnRestart: true },
        { isOnline: online, schedulerStateRepository: repo },
      );
      const victim = probe("victim");
      sched.register(victim.syncable);
      repo.arm("victim", 2, () => {
        race.write(db, "victim");
      });
      sched.start();
      await macrotask();
      expect(repo.fired).toBe(true);
      expect(victim.calls()).toBe(0);

      if (race.restore !== undefined) {
        race.restore(db, sched, "victim");
        await within(victim.entered, "the connector to run once its state is restored");
        expect(victim.calls()).toBe(1);
      }
      await sched.stop();
      db.close();
    });
  }
});

describe("SyncScheduler — a connector withdrawn mid-run records nothing afterwards", () => {
  for (const outcome of ["throws unauthenticated", "returns"] as const) {
    test(`unregister during a running sync that ${outcome}: no sync_state row, no notify, force rejected`, async () => {
      const db = openMemoryIndexDatabase();
      const notified: string[] = [];
      const sched = new SyncScheduler(
        ctxFor(db),
        {},
        { isOnline: online, notify: async (title) => void notified.push(title) },
      );
      const release = deferred();
      const p = probe("withdrawn", async () => {
        await release.promise;
        if (outcome === "returns") return OK;
        throw new UnauthenticatedError();
      });
      sched.register(p.syncable);
      const forced = sched.forceSync("withdrawn").then(
        () => "resolved",
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
      await within(p.entered, "sync entered");
      sched.unregister("withdrawn");
      // What `extension remove`'s purge does next: the health row goes.
      db.run("DELETE FROM sync_state WHERE connector_id = ?", ["withdrawn"]);
      release.resolve();
      expect(await within(forced, "force settled")).toBe("Connector removed");
      await macrotask();
      const rows = db
        .query("SELECT COUNT(*) AS c FROM sync_state WHERE connector_id = ?")
        .get("withdrawn") as { c: number };
      expect(rows.c).toBe(0);
      expect(notified).toEqual([]);
      await sched.stop();
      db.close();
    });
  }

  test("unregister while the configured check's vault read is pending: no egress, no health row, no sync()", async () => {
    const db = openMemoryIndexDatabase();
    const base = createMemoryVault();
    await base.set("withdrawn.token", "tok");
    const getEntered = deferred();
    const gate = deferred();
    // A vault whose read parks until released, so `unregister` lands inside the configured check.
    const vault: NimbusVault = {
      ...base,
      get: async (key: string) => {
        getEntered.resolve();
        await gate.promise;
        return base.get(key);
      },
    };
    const egress: string[] = [];
    const sched = new SyncScheduler(
      ctxFor(db, {
        vault,
        extensionCredentialsFor: (id) =>
          id === "withdrawn" ? { token: { env: "T", vaultKey: "withdrawn.token" } } : undefined,
      }),
      {},
      { isOnline: online, appendSyncEgress: (r) => void egress.push(r.method) },
    );
    const p = probe("withdrawn");
    sched.register(p.syncable);
    const forced = sched.forceSync("withdrawn").then(
      () => "resolved",
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    await within(getEntered.promise, "configured check entered");
    sched.unregister("withdrawn");
    // What `extension remove`'s purge does next: the health row goes.
    db.run("DELETE FROM sync_state WHERE connector_id = ?", ["withdrawn"]);
    gate.resolve();
    expect(await within(forced, "force settled")).toBe("Connector removed");
    await macrotask();
    expect(egress).toEqual([]);
    expect(p.calls()).toBe(0);
    const rows = db
      .query("SELECT COUNT(*) AS c FROM sync_state WHERE connector_id = ?")
      .get("withdrawn") as { c: number };
    expect(rows.c).toBe(0);
    await sched.stop();
    db.close();
  });
});
