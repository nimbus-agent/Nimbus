import { describe, expect, test } from "bun:test";
import { DEFAULT_FLEET_CONFIG, type NimbusFleetJobToml } from "../config/fleet-toml.ts";
import type { FleetInvoker } from "./fleet-invoker.ts";
import { DEFAULT_TICK_MS, FleetReloadingError, FleetScheduler } from "./fleet-scheduler.ts";
import { createFleetRemoteBudget } from "./fleet-synthesis-router.ts";
import {
  AC_IDLE,
  done,
  JOBS,
  NOW,
  ON_BATTERY,
  setupFleetSchedulerTests,
  sleep,
} from "./testing/fleet-scheduler.test-helpers.ts";

const fixture = setupFleetSchedulerTests();
const { build } = fixture;

describe("FleetScheduler.start/stop", () => {
  test("start() ticks the loop and stop() halts it", async () => {
    let probed = 0;
    const s = build({
      probes: [ON_BATTERY], // defers immediately: the tick is what is under test, not the work
      invoke: async (job) => done(job.name),
      tickMs: 5,
      onProbe: () => {
        probed += 1;
      },
    });
    s.start();
    await sleep(60);
    const afterStart = probed;
    expect(afterStart).toBeGreaterThan(0);
    s.stop();
    await sleep(40);
    expect(probed).toBe(afterStart);
  });

  test("start() is idempotent — a second call installs no second interval", async () => {
    // The assertion that makes this real: if `start()` installed a second timer, `stop()` would
    // clear only the most recent one and the first would keep probing forever.
    let probed = 0;
    const s = build({
      probes: [ON_BATTERY],
      invoke: async (job) => done(job.name),
      tickMs: 5,
      onProbe: () => {
        probed += 1;
      },
    });
    s.start();
    s.start();
    s.stop();
    await sleep(50);
    expect(probed).toBe(0);
  });

  test("stop() before start() is a no-op, and the default tick installs cleanly", () => {
    // No `tickMs`, so this exercises the production `DEFAULT_TICK_MS` arm. A 60 s interval will
    // not fire inside the test; `unref` is what keeps it from holding the runner open. Exercising
    // the arm proves nothing about the VALUE, and a regression to 60 ms would turn the fleet into
    // a hot loop while every test here stayed green — so assert the constant outright.
    expect(DEFAULT_TICK_MS).toBe(60_000);
    const s = build({ probes: [AC_IDLE], invoke: async (job) => done(job.name) });
    expect(() => s.stop()).not.toThrow();
    s.start();
    expect(() => s.stop()).not.toThrow();
  });

  test("a tick whose run rejects is swallowed, not left as an unhandled rejection", async () => {
    // `runOnce` throws on the disabled arms, and a timer callback has no caller to catch for it.
    // An unhandled rejection from the fleet timer would take the whole gateway process down —
    // over an optional, default-off feature.
    let rejections = 0;
    const onRejection = (): void => {
      rejections += 1;
    };
    process.on("unhandledRejection", onRejection);
    const s = new FleetScheduler({
      store: fixture.store,
      jobs: JOBS,
      config: { ...DEFAULT_FLEET_CONFIG, enabled: true },
      capabilityDisabled: true, // every tick rejects
      hostActivity: { probe: async () => AC_IDLE },
      invoke: async (job) => done(job.name),
      now: () => NOW,
      tickMs: 5,
      remoteBudget: createFleetRemoteBudget(false, 0),
      enumerate: () => {
        throw new Error("test bug: no enumerator configured");
      },
    });
    s.start();
    await sleep(40);
    s.stop();
    process.off("unhandledRejection", onRejection);
    expect(rejections).toBe(0);
  });
});

describe("FleetScheduler.retire", () => {
  const ONE_JOB: readonly NimbusFleetJobToml[] = [JOBS[0] as NimbusFleetJobToml];

  function blocking(): { invoke: FleetInvoker; release: () => void } {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    return {
      invoke: async (job) => {
        await gate;
        return done(job.name);
      },
      release,
    };
  }

  test("retire waits for the in-flight run", async () => {
    const b = blocking();
    const s = build({ probes: [AC_IDLE], invoke: b.invoke, jobs: ONE_JOB });
    const run = s.runOnce({ force: true });
    await sleep(5);
    let retired = false;
    const r = s.retire().then(() => {
      retired = true;
    });
    await sleep(20);
    expect(retired).toBe(false);
    b.release();
    const summary = await run;
    await r;
    expect(summary.jobsAttempted).toBe(1);
    expect(retired).toBe(true);
  });

  test("a retired scheduler refuses new runs", async () => {
    let calls = 0;
    const s = build({
      probes: [AC_IDLE],
      invoke: async (job) => {
        calls += 1;
        return done(job.name);
      },
    });
    await s.retire();
    await expect(s.runOnce()).rejects.toBeInstanceOf(FleetReloadingError);
    expect(calls).toBe(0);
  });

  test("retire stops the tick", async () => {
    let calls = 0;
    const s = build({
      probes: [AC_IDLE],
      tickMs: 10,
      invoke: async (job) => {
        calls += 1;
        return done(job.name);
      },
    });
    s.start();
    await s.retire();
    await sleep(50);
    expect(calls).toBe(0);
  });

  test("start() after retire() arms no tick", async () => {
    const s = build({ probes: [AC_IDLE], tickMs: 10, invoke: async (job) => done(job.name) });
    await s.retire();
    s.start();
    expect((s as unknown as { timer: unknown }).timer).toBeUndefined();
  });

  test("retire with nothing in flight resolves at once", async () => {
    const s = build({ probes: [AC_IDLE], invoke: async (job) => done(job.name) });
    await expect(s.retire()).resolves.toBeUndefined();
    expect(() => s.stop()).not.toThrow();
  });

  test("retire is idempotent", async () => {
    const b = blocking();
    const s = build({ probes: [AC_IDLE], invoke: b.invoke, jobs: ONE_JOB });
    const run = s.runOnce({ force: true });
    await sleep(5);
    const first = s.retire();
    const second = s.retire();
    expect(second).toBe(first);
    let settled = false;
    void first.then(() => {
      settled = true;
    });
    await sleep(20);
    expect(settled).toBe(false);
    b.release();
    await run;
    await first;
    expect(settled).toBe(true);
  });

  test("retire in the same turn as runOnce still waits", async () => {
    const b = blocking();
    const s = build({ probes: [AC_IDLE], invoke: b.invoke, jobs: ONE_JOB });
    const run = s.runOnce({ force: true });
    let retired = false;
    const r = s.retire().then(() => {
      retired = true;
    });
    await sleep(20);
    expect(retired).toBe(false);
    b.release();
    await run;
    await r;
    expect(retired).toBe(true);
  });

  test("retire swallows a failing run, which its own caller still sees", async () => {
    const s = build({
      probes: [AC_IDLE],
      jobs: ONE_JOB,
      invoke: async () => {
        throw new Error("boom");
      },
    });
    const run = s.runOnce({ force: true });
    const outcome = run.then(
      () => "resolved",
      () => "rejected",
    );
    await expect(s.retire()).resolves.toBeUndefined();
    expect(await outcome).toBe("rejected");
  });
});
