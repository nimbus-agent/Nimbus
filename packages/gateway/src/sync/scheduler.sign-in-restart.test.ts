import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getConnectorHealth } from "../connectors/health.ts";
import { LocalIndex } from "../index/local-index.ts";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { SyncScheduler } from "./scheduler.ts";
import { loadSchedulerState, setNextSyncAt } from "./scheduler-store.ts";
import { ctxFor, deferred, OK, online, within } from "./testing/scheduler.coverage.test-helpers.ts";
import { sleep } from "./testing/scheduler.test-helpers.ts";
import { RateLimitError, type Syncable, type SyncResult, UnauthenticatedError } from "./types.ts";

let db: Database;
let index: LocalIndex;
let notices: string[];
let sched: SyncScheduler;

beforeEach(() => {
  db = openMemoryIndexDatabase();
  index = new LocalIndex(db);
  notices = [];
  sched = new SyncScheduler(
    ctxFor(db),
    {},
    {
      isOnline: online,
      random: () => 0,
      notify: async (title) => {
        notices.push(title);
      },
    },
  );
});

afterEach(async () => {
  await sched.stop();
  db.close();
});

/** A connector whose every run waits for the test to say how it ends. */
function held(serviceId: string): {
  connector: Syncable;
  next: () => Promise<PromiseWithResolvers<SyncResult>>;
  runs: () => number;
} {
  const pending: PromiseWithResolvers<SyncResult>[] = [];
  let taken = 0;
  return {
    connector: {
      serviceId,
      defaultIntervalMs: 3_600_000,
      initialSyncDepthDays: 30,
      sync: () => {
        const run = Promise.withResolvers<SyncResult>();
        pending.push(run);
        return run.promise;
      },
    },
    next: async () => {
      for (let i = 0; i < 300 && pending.length <= taken; i += 1) await sleep(10);
      const run = pending[taken];
      if (run === undefined) throw new Error("no run started");
      taken += 1;
      return run;
    },
    runs: () => pending.length,
  };
}

/** What a sign-in does to the schedule. */
function signIn(serviceId: string): string[] {
  sched.credentialReplaced([serviceId]);
  return index.restartAfterSignIn([serviceId], Date.now());
}

const telemetryErrors = (id: string): number =>
  db
    .query<{ n: number }, [string]>(
      "SELECT COUNT(*) n FROM sync_telemetry WHERE service = ? AND error_msg IS NOT NULL",
    )
    .get(id)?.n ?? 0;

describe("a sign-in and the running scheduler", () => {
  test("five failures stop the connector; after a sign-in the next tick runs it, not forced", async () => {
    let failing = true;
    const forced: boolean[] = [];
    sched.register({
      serviceId: "svc",
      defaultIntervalMs: 3_600_000,
      initialSyncDepthDays: 30,
      sync: async () => {
        if (failing) throw new Error("boom");
        forced.push(false);
        return OK;
      },
    });
    for (let i = 0; i < 5; i += 1) await expect(sched.forceSync("svc")).rejects.toThrow();
    expect(loadSchedulerState(db, "svc")?.status).toBe("error");

    sched.start();
    failing = false;
    await sleep(80);
    expect(forced).toHaveLength(0);
    expect(signIn("svc")).toEqual(["svc"]);
    for (let i = 0; i < 300 && forced.length === 0; i += 1) await sleep(10);
    expect(forced).toHaveLength(1);
    expect(loadSchedulerState(db, "svc")?.status).toBe("ok");
  });

  test.each([
    ["a plain error", () => new Error("boom")],
    ["an UnauthenticatedError", () => new UnauthenticatedError("HTTP 401")],
    ["a RateLimitError", () => new RateLimitError(new Date(Date.now() + 3_600_000))],
  ])("a run in flight during the sign-in that throws %s leaves it due now", async (_, thrown) => {
    const h = held("svc");
    sched.register(h.connector);
    sched.start();
    const first = await h.next();
    signIn("svc");
    first.reject(thrown());
    const second = await h.next();
    expect(telemetryErrors("svc")).toBe(1);
    expect(loadSchedulerState(db, "svc")).toMatchObject({
      status: "ok",
      error_msg: null,
      consecutive_failures: 0,
    });
    expect(getConnectorHealth(db, "svc").state).not.toBe("unauthenticated");
    expect(getConnectorHealth(db, "svc").state).not.toBe("rate_limited");
    expect(notices).toEqual([]);

    // The next run is not marked: its failure counts again.
    second.reject(new Error("boom"));
    for (let i = 0; i < 300 && loadSchedulerState(db, "svc")?.status !== "backoff"; i += 1) {
      await sleep(10);
    }
    expect(loadSchedulerState(db, "svc")?.consecutive_failures).toBe(1);
  });

  test("a marked run that had failed four times before does not stop the restarted connector", async () => {
    const h = held("svc");
    sched.register(h.connector);
    for (let i = 0; i < 4; i += 1) {
      const run = sched.forceSync("svc");
      (await h.next()).reject(new Error("boom"));
      await expect(run).rejects.toThrow();
    }
    const fifth = sched.forceSync("svc");
    const inFlight = await h.next();
    expect(signIn("svc")).toEqual(["svc"]);
    inFlight.reject(new Error("boom"));
    await expect(within(fifth, "fifth")).rejects.toThrow("boom");
    expect(loadSchedulerState(db, "svc")?.status).toBe("ok");
    // Due at once, so the next run has already started.
    (await h.next()).resolve(OK);
  });

  test("a marked run that succeeds is recorded as usual", async () => {
    const h = held("svc");
    sched.register(h.connector);
    const run = sched.forceSync("svc");
    const inFlight = await h.next();
    signIn("svc");
    inFlight.resolve({ ...OK, cursor: "new" });
    await within(run, "run");
    expect(loadSchedulerState(db, "svc")).toMatchObject({ status: "ok", cursor: "new" });
    expect(getConnectorHealth(db, "svc").state).toBe("healthy");
  });

  test("a service with no running job gets no mark", async () => {
    const h = held("svc");
    sched.register(h.connector);
    sched.credentialReplaced(["svc", "nobody"]);
    const run = sched.forceSync("svc");
    (await h.next()).reject(new Error("boom"));
    await expect(run).rejects.toThrow("boom");
    expect(loadSchedulerState(db, "svc")?.status).toBe("backoff");
  });

  test("a removed connector signed in again: the reinstated run is not marked", async () => {
    const h = held("svc");
    sched.register(h.connector);
    sched.start();
    (await h.next()).resolve(OK);
    sched.unregister("svc");
    signIn("svc");
    setNextSyncAt(db, "svc", Date.now());
    sched.reinstate("svc");
    (await h.next()).reject(new Error("boom"));
    for (let i = 0; i < 300 && loadSchedulerState(db, "svc")?.status !== "backoff"; i += 1) {
      await sleep(10);
    }
    expect(loadSchedulerState(db, "svc")?.consecutive_failures).toBe(1);
  });
});

describe("a run that looks while a sign-in has deleted the old key", () => {
  /** A vault whose GitHub PAT read can be held, to sit a run inside its configured probe. */
  function gatedVault(): {
    vault: NimbusVault;
    reading: Promise<void>;
    answer: (value: string | null) => void;
  } {
    const reading = deferred();
    const read = deferred<string | null>();
    const vault: NimbusVault = {
      get: (key) => {
        if (key !== "github.pat") return Promise.resolve(null);
        reading.resolve();
        return read.promise;
      },
      set: async () => {},
      delete: async () => {},
      listKeys: async () => [],
    };
    return { vault, reading: reading.promise, answer: read.resolve };
  }

  test("ended before the sign-in was: the sign-in makes it due now", async () => {
    let value: string | null = null;
    const h = held("github");
    const s = new SyncScheduler(
      ctxFor(db, {
        vault: {
          get: async (key) => (key === "github.pat" ? value : null),
          set: async () => {},
          delete: async () => {},
          listKeys: async () => [],
        },
      }),
      {},
      { isOnline: online },
    );
    s.register(h.connector);
    await s.forceSync("github");
    expect(h.runs()).toBe(0);
    const skipped = loadSchedulerState(db, "github");
    expect(skipped?.next_sync_at ?? 0).toBeGreaterThan(Date.now() + 60_000);

    value = "ghp_new";
    s.credentialReplaced(["github"]);
    expect(index.restartAfterSignIn(["github"], Date.now())).toEqual(["github"]);
    expect(loadSchedulerState(db, "github")?.next_sync_at ?? 0).toBeLessThanOrEqual(Date.now());
    await s.stop();
  });

  test("still looking across the sign-in: records nothing and answers its caller", async () => {
    const gate = gatedVault();
    const s = new SyncScheduler(ctxFor(db, { vault: gate.vault }), {}, { isOnline: online });
    const h = held("github");
    s.register(h.connector);
    const run = s.forceSync("github");
    await gate.reading;
    const before = loadSchedulerState(db, "github");
    s.credentialReplaced(["github"]);
    gate.answer(null);
    await within(run, "the skipped run");
    expect(h.runs()).toBe(0);
    expect(loadSchedulerState(db, "github")).toEqual(before as NonNullable<typeof before>);
    const health = db.query("SELECT * FROM sync_state WHERE connector_id = 'github'").all();
    expect(health).toEqual([]);
    await s.stop();
  });
});
