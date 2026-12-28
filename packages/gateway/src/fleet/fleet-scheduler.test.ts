import { describe, expect, test } from "bun:test";
import type { NimbusFleetJobToml } from "../config/fleet-toml.ts";
import { isJobDue } from "./fleet-scheduler.ts";
import {
  AC_IDLE,
  done,
  NOW,
  ON_BATTERY,
  requireRunId,
  setupFleetSchedulerTests,
  sleep,
} from "./testing/fleet-scheduler.test-helpers.ts";

const fixture = setupFleetSchedulerTests();
const { build, runRow } = fixture;

describe("isJobDue", () => {
  const job: NimbusFleetJobToml = {
    name: "a",
    agent: "catchup",
    intervalSeconds: 1,
    params: {},
    digestMinDelta: 1,
    sweep: null,
  };

  test("a job with no state at all is due", () => {
    expect(isJobDue(job, undefined, NOW)).toBe(true);
  });

  test("a job that has only ever failed is due once its backoff expires", () => {
    // Keyed on lastSuccessAt, not lastAttemptAt: a failed job must retry when the backoff ends,
    // not wait a further full interval on top of it.
    const state = {
      jobId: "a",
      lastAttemptAt: NOW - 10,
      lastSuccessAt: null,
      consecutiveFailures: 3,
      backoffUntil: NOW - 1,
      lastError: "boom",
    };
    expect(isJobDue(job, state, NOW)).toBe(true);
    expect(isJobDue(job, { ...state, backoffUntil: NOW + 1 }, NOW)).toBe(false);
  });

  test("the interval is measured from the last SUCCESS", () => {
    const base = {
      jobId: "a",
      lastAttemptAt: NOW,
      consecutiveFailures: 0,
      backoffUntil: null,
      lastError: null,
    };
    expect(isJobDue(job, { ...base, lastSuccessAt: NOW - 999 }, NOW)).toBe(false);
    expect(isJobDue(job, { ...base, lastSuccessAt: NOW - 1_000 }, NOW)).toBe(true);
  });
});

describe("FleetScheduler.runOnce", () => {
  test("runs jobs strictly one at a time", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const s = build({
      probes: [AC_IDLE],
      invoke: async (job) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(5);
        inFlight -= 1;
        return done(job.name);
      },
    });
    const summary = await s.runOnce();
    expect(maxInFlight).toBe(1);
    expect(summary.outcome).toBe("completed");
    expect(summary.jobsCompleted).toBe(2);
    expect(summary.jobsUnattempted).toBe(0);
    // Counters agreeing is not proof the work happened: assert the persisted effect too.
    expect(
      fixture.store
        .listBriefs({ limit: 10, now: NOW })
        .map((b) => b.jobId)
        .sort(),
    ).toEqual(["a", "b"]);
    expect(summary.runId).not.toBeNull();
    expect(runRow(requireRunId(summary))).toMatchObject({
      outcome: "completed",
      jobs_attempted: 2,
      jobs_completed: 2,
    });
  });

  test("refuses on battery and records deferred, attempting nothing", async () => {
    let called = 0;
    const s = build({
      probes: [ON_BATTERY],
      invoke: async (job) => {
        called += 1;
        return done(job.name);
      },
    });
    const summary = await s.runOnce();
    expect(summary.outcome).toBe("deferred");
    expect(called).toBe(0);
    // The refusal is DISCLOSED, not silent: a deferred run row records the host state that
    // caused it, which is the only way an owner can tell "never ran" from "kept deferring".
    expect(summary.runId).not.toBeNull();
    expect(runRow(requireRunId(summary))).toMatchObject({
      outcome: "deferred",
      jobs_attempted: 0,
      // Nothing was assessed for dueness, so nothing may be reported as not-due.
      jobs_skipped_not_due: 0,
    });
    expect(fixture.store.listBriefs({ limit: 10, now: NOW })).toHaveLength(0);
  });

  test("yields at a job boundary when the user returns mid-run", async () => {
    // Probe 1 admits the run; probe 2 (between jobs) shows the user back.
    const s = build({ probes: [AC_IDLE, ON_BATTERY], invoke: async (job) => done(job.name) });
    const summary = await s.runOnce();
    expect(summary.outcome).toBe("yielded");
    expect(summary.jobsCompleted).toBe(1);
    expect(summary.jobsUnattempted).toBe(1);
    // Stopped at a boundary, not mid-brief: the one completed job's brief is intact and there is
    // no second, partial row.
    expect(fixture.store.listBriefs({ limit: 10, now: NOW }).map((b) => b.jobId)).toEqual(["a"]);
  });

  test("a failing job backs off and the run continues", async () => {
    const s = build({
      probes: [AC_IDLE],
      invoke: async (job) =>
        job.name === "a" ? { status: "failed", error: "boom" } : done(job.name),
    });
    const summary = await s.runOnce();
    expect(summary.outcome).toBe("completed");
    expect(summary.jobsAttempted).toBe(2);
    expect(summary.jobsCompleted).toBe(1);
    expect(fixture.store.loadJobState("a")?.consecutiveFailures).toBe(1);
    expect(fixture.store.loadJobState("a")?.backoffUntil).toBeGreaterThan(NOW);
    expect(fixture.store.loadJobState("a")?.lastError).toBe("boom");
    // The failure is isolated: the later job still produced its brief.
    expect(fixture.store.listBriefs({ limit: 10, now: NOW }).map((b) => b.jobId)).toEqual(["b"]);
  });

  test("a job that ran within its interval is NOT due", async () => {
    // Without this check the 60-second tick reruns every job every minute: a daily job would
    // produce 60 briefs an hour all night, and `interval_seconds` would be parsed and never read.
    fixture.store.recordJobSuccess("a", NOW - 500); // 0.5 s ago; interval is 1 s
    const ran: string[] = [];
    const s = build({
      probes: [AC_IDLE],
      invoke: async (job) => {
        ran.push(job.name);
        return done(job.name);
      },
    });
    const summary = await s.runOnce();
    expect(ran).toEqual(["b"]);
    expect(summary.jobsAttempted).toBe(1);
    // "not due" is NOT "unattempted": job `a` was never going to run this tick, so reporting it as
    // unattempted would make an ordinary tick read as a run that gave up on a job.
    expect(summary.jobsSkippedNotDue).toBe(1);
    expect(summary.jobsUnattempted).toBe(0);
    // And it is PERSISTED, not just returned: the summary object is gone the moment `runOnce`
    // returns, so a `nimbus fleet status` reading history from SQLite must see the same number.
    expect(runRow(requireRunId(summary))).toMatchObject({
      outcome: "completed",
      jobs_attempted: 1,
      jobs_completed: 1,
      jobs_skipped_not_due: 1,
    });
    // A not-due job must not leave a brief behind either — the counter and the table must agree.
    expect(fixture.store.listBriefs({ limit: 10, now: NOW }).map((b) => b.jobId)).toEqual(["b"]);
  });

  test("not-due and stopped-short are reported as DISTINCT numbers", async () => {
    // Three jobs, three different fates in one run: `a` is not due, `b` runs, and the re-probe
    // before `c` shows the user back so the run yields with `c` never attempted.
    //
    // This is the test that fails if the two are conflated: summing them gives
    // jobsUnattempted === 2, which reads as "the fleet was stopped before it got to two jobs" when
    // only ONE job was actually cut short. The spec calls a run that under-reports what it was
    // configured for a disclosure failure; over-reporting what it abandoned is the same failure.
    const jobs: readonly NimbusFleetJobToml[] = [
      {
        name: "a",
        agent: "catchup",
        intervalSeconds: 1,
        params: {},
        digestMinDelta: 1,
        sweep: null,
      },
      {
        name: "b",
        agent: "ownership",
        intervalSeconds: 1,
        params: {},
        digestMinDelta: 1,
        sweep: null,
      },
      {
        name: "c",
        agent: "impact",
        intervalSeconds: 1,
        params: {},
        digestMinDelta: 1,
        sweep: null,
      },
    ];
    fixture.store.recordJobSuccess("a", NOW); // not due: zero elapsed against a 1 s interval
    const ran: string[] = [];
    const s = build({
      jobs,
      probes: [AC_IDLE, ON_BATTERY],
      invoke: async (job) => {
        ran.push(job.name);
        return done(job.name);
      },
    });
    const summary = await s.runOnce();
    expect(ran).toEqual(["b"]);
    expect(summary.outcome).toBe("yielded");
    expect(summary.jobsAttempted).toBe(1);
    expect(summary.jobsCompleted).toBe(1);
    expect(summary.jobsSkippedNotDue).toBe(1); // a
    expect(summary.jobsUnattempted).toBe(1); // c — and NOT 2
    // The distinction survives into the row a later reader will see, not only into the summary.
    expect(runRow(requireRunId(summary))).toMatchObject({
      outcome: "yielded",
      jobs_attempted: 1,
      jobs_completed: 1,
      jobs_skipped_not_due: 1,
    });
  });

  test("a job whose interval has elapsed is due again", async () => {
    // The inverse control for the test above: a due check that refused EVERYTHING would satisfy
    // that one and fail this one, so the pair pins the predicate from both sides.
    fixture.store.recordJobSuccess("a", NOW - 5_000); // 5 s ago; interval is 1 s
    const ran: string[] = [];
    const s = build({
      probes: [AC_IDLE],
      invoke: async (job) => {
        ran.push(job.name);
        return done(job.name);
      },
    });
    await s.runOnce();
    expect(ran).toEqual(["a", "b"]);
  });

  test("a second tick while a run is in flight is refused, not run concurrently", async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    const s = build({
      probes: [AC_IDLE],
      invoke: async (job) => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await sleep(20);
        concurrent -= 1;
        return done(job.name);
      },
    });
    // A run can outlast the 60 s tick — a cold `ownership` + `impact` with synthesis easily does.
    const [first, second] = await Promise.all([s.runOnce(), s.runOnce()]);
    expect(maxConcurrent).toBe(1);
    expect([first.outcome, second.outcome].sort()).toEqual(["completed", "deferred"]);
    expect([first.runId, second.runId]).toContain(null); // the refused one opened no run row
    // The refused tick evaluated nothing for dueness, so it must claim no not-due skips.
    const refused = first.runId === null ? first : second;
    expect(refused.jobsUnattempted).toBe(2);
    expect(refused.jobsSkippedNotDue).toBe(0);
    // Exactly ONE `fleet_run` row exists. Without the guard the second tick opens its own row and
    // interleaves its writes with the first — the counter check alone would not see that.
    const runs = fixture.db.query(`SELECT COUNT(*) AS n FROM fleet_run`).get() as { n: number };
    expect(runs.n).toBe(1);
    expect(fixture.store.listBriefs({ limit: 10, now: NOW })).toHaveLength(2);
  });

  test("the in-flight guard is released after a run, so the next tick proceeds", async () => {
    // A guard that latches is as broken as no guard: the fleet would run exactly once per boot.
    const s = build({ probes: [AC_IDLE], invoke: async (job) => done(job.name) });
    await s.runOnce();
    const second = await s.runOnce({ force: true });
    expect(second.outcome).toBe("completed");
    expect(second.runId).not.toBeNull();
  });

  test("a throwing invoker closes the run as failed and releases the guard", async () => {
    // The invoker CONTRACT returns `{ status: "failed" }`, so a throw means something below it
    // broke that contract. The run row must still be closed: an `outcome` left NULL reads as
    // "still running" forever, and a latched `inFlight` would wedge the fleet until the next boot.
    let boom = true;
    const s = build({
      probes: [AC_IDLE],
      invoke: async (job) => {
        if (boom) {
          boom = false;
          throw new Error("invoker exploded");
        }
        return done(job.name);
      },
    });
    await expect(s.runOnce()).rejects.toThrow(/invoker exploded/);
    const failed = fixture.db
      .query(`SELECT COUNT(*) AS n FROM fleet_run WHERE outcome = 'failed'`)
      .get() as {
      n: number;
    };
    expect(failed.n).toBe(1);

    const after = await s.runOnce({ force: true });
    expect(after.runId).not.toBeNull();
    expect(after.outcome).toBe("completed");
  });
});
