import { describe, expect, test } from "bun:test";
import type { NimbusFleetJobToml } from "../config/fleet-toml.ts";
import {
  AC_IDLE,
  done,
  NOW,
  ON_BATTERY,
  requireRunId,
  setupFleetSchedulerTests,
} from "./testing/fleet-scheduler.test-helpers.ts";

const fixture = setupFleetSchedulerTests();
const { build, runRow, expectRowIsSelfDescribing } = fixture;

describe("FleetScheduler.runOnce", () => {
  // in_scope - attempted - skipped_not_due === unattempted, on all three outcomes. That identity
  // is the property worth pinning, more than any single field: it is what lets a human read a
  // fleet_run row months later and answer "how many jobs did not get to run" without the config
  // that produced it — which by then may have been edited. One test per outcome rather than three
  // runs in one body, because a run leaves `fleet_job_state` behind and a later run in the same
  // database would be judged against the earlier one's successes.
  const THREE_JOBS: readonly NimbusFleetJobToml[] = [
    { name: "a", agent: "catchup", intervalSeconds: 1, params: {}, digestMinDelta: 1, sweep: null },
    {
      name: "b",
      agent: "ownership",
      intervalSeconds: 1,
      params: {},
      digestMinDelta: 1,
      sweep: null,
    },
    { name: "c", agent: "impact", intervalSeconds: 1, params: {}, digestMinDelta: 1, sweep: null },
  ];

  test("a COMPLETED run's row is self-describing", async () => {
    const summary = await build({
      probes: [AC_IDLE],
      invoke: async (job) => done(job.name),
    }).runOnce();
    expect(summary.outcome).toBe("completed");
    expect(summary.jobsUnattempted).toBe(0);
    expect(expectRowIsSelfDescribing(summary)).toMatchObject({
      jobs_in_scope: 2,
      jobs_attempted: 2,
      jobs_skipped_not_due: 0,
    });
  });

  test("a YIELDED run's row is self-describing, with a not-due job in the mix", async () => {
    fixture.store.recordJobSuccess("a", NOW); // `a` not due; `c` cut off by the mid-run re-probe
    const summary = await build({
      jobs: THREE_JOBS,
      probes: [AC_IDLE, ON_BATTERY],
      invoke: async (job) => done(job.name),
    }).runOnce();
    expect(summary.outcome).toBe("yielded");
    expect(summary.jobsUnattempted).toBe(1);
    expect(expectRowIsSelfDescribing(summary)).toMatchObject({
      jobs_in_scope: 3,
      jobs_attempted: 1,
      jobs_skipped_not_due: 1,
    });
  });

  test("a DEFERRED run's row is self-describing — the case that motivated jobs_in_scope", async () => {
    // Attempted 0, skipped 0, and before `jobs_in_scope` no record whatsoever of how many jobs were
    // waiting behind the refusal: the row could not tell "nothing configured" from "three jobs, all
    // held". This is the read a human makes after a night on battery.
    const summary = await build({
      jobs: THREE_JOBS,
      probes: [ON_BATTERY],
      invoke: async (job) => done(job.name),
    }).runOnce();
    expect(summary.outcome).toBe("deferred");
    expect(summary.jobsUnattempted).toBe(3);
    expect(expectRowIsSelfDescribing(summary)).toMatchObject({
      jobs_in_scope: 3,
      jobs_attempted: 0,
      jobs_skipped_not_due: 0,
    });
  });

  test("a close() failure does not mask the error that failed the run", async () => {
    // `close()` writes to SQLite and can itself throw. If it did, its error would REPLACE the one
    // that actually broke the run and the diagnosis would be lost — the row ends up unclosed
    // either way, so masking the cause buys nothing. Here the table is dropped mid-run so the
    // `UPDATE fleet_run` in `close("failed")` fails; the caller must still see `invoker exploded`.
    const s = build({
      probes: [AC_IDLE],
      invoke: async () => {
        fixture.db.run("DROP TABLE fleet_brief");
        fixture.db.run("DROP TABLE fleet_run");
        throw new Error("invoker exploded");
      },
    });
    await expect(s.runOnce()).rejects.toThrow(/invoker exploded/);
  });

  test("runOnce({ jobName }) runs only that job", async () => {
    const ran: string[] = [];
    const s = build({
      probes: [AC_IDLE],
      invoke: async (job) => {
        ran.push(job.name);
        return done(job.name);
      },
    });
    await s.runOnce({ jobName: "b", force: true });
    expect(ran).toEqual(["b"]);
  });

  test("an unknown jobName throws rather than running everything", async () => {
    let called = 0;
    const s = build({
      probes: [AC_IDLE],
      invoke: async (job) => {
        called += 1;
        return done(job.name);
      },
    });
    await expect(s.runOnce({ jobName: "nope" })).rejects.toThrow(/no such fleet job/);
    expect(called).toBe(0);
  });

  test("a job inside its backoff window is skipped", async () => {
    fixture.store.recordJobFailure("a", NOW, "boom"); // backoff ends 1h later
    const ran: string[] = [];
    const s = build({
      probes: [AC_IDLE],
      invoke: async (job) => {
        ran.push(job.name);
        return done(job.name);
      },
    });
    await s.runOnce();
    expect(ran).toEqual(["b"]);
  });

  test("force runs on battery — admission is what it overrides", async () => {
    let called = 0;
    const s = build({
      probes: [ON_BATTERY],
      invoke: async (job) => {
        called += 1;
        return done(job.name);
      },
    });
    const summary = await s.runOnce({ force: true });
    expect(called).toBe(2);
    expect(summary.outcome).toBe("completed");
  });

  test("force does NOT override the interval or the backoff — its scope is admission only", async () => {
    fixture.store.recordJobSuccess("a", NOW); // not due
    fixture.store.recordJobFailure("b", NOW, "boom"); // inside its backoff
    const ran: string[] = [];
    const s = build({
      probes: [AC_IDLE],
      invoke: async (job) => {
        ran.push(job.name);
        return done(job.name);
      },
    });
    const summary = await s.runOnce({ force: true });
    expect(ran).toEqual([]);
    expect(summary.jobsSkippedNotDue).toBe(2);
  });

  // The schedule bypass keys on NAMING a job, not on `--force`. Two triggers, two scopes: a person
  // asking for one job by name has made the scheduling decision themselves, while `--force` speaks
  // only to host admission. A scheduled tick passes neither and is bound by both.
  describe("naming a job bypasses the schedule, a tick does not", () => {
    test("a named run of a not-yet-due job RUNS", async () => {
      fixture.store.recordJobSuccess("a", NOW); // ran this instant; interval_seconds = 1
      const ran: string[] = [];
      const s = build({
        probes: [AC_IDLE],
        invoke: async (job) => {
          ran.push(job.name);
          return done(job.name);
        },
      });
      const summary = await s.runOnce({ jobName: "a" });
      expect(ran).toEqual(["a"]);
      expect(summary.jobsAttempted).toBe(1);
      expect(summary.jobsSkippedNotDue).toBe(0);
    });

    test("a named run of a job inside its backoff RUNS", async () => {
      fixture.store.recordJobFailure("b", NOW, "boom"); // backoff armed, expires in the future
      const ran: string[] = [];
      const s = build({
        probes: [AC_IDLE],
        invoke: async (job) => {
          ran.push(job.name);
          return done(job.name);
        },
      });
      const summary = await s.runOnce({ jobName: "b" });
      expect(ran).toEqual(["b"]);
      expect(summary.jobsAttempted).toBe(1);
      expect(summary.jobsSkippedNotDue).toBe(0);
    });

    test("a scheduled tick runs NEITHER — both are still held by the schedule", async () => {
      fixture.store.recordJobSuccess("a", NOW); // not due
      fixture.store.recordJobFailure("b", NOW, "boom"); // inside its backoff
      const ran: string[] = [];
      const s = build({
        probes: [AC_IDLE],
        invoke: async (job) => {
          ran.push(job.name);
          return done(job.name);
        },
      });
      const summary = await s.runOnce();
      expect(ran).toEqual([]);
      expect(summary.jobsAttempted).toBe(0);
      expect(summary.jobsSkippedNotDue).toBe(2);
    });

    test("a named run still records its outcome, so backoff re-arms for the scheduled path", async () => {
      fixture.store.recordJobFailure("b", NOW, "boom");
      const s = build({
        probes: [AC_IDLE],
        invoke: async () => ({ status: "failed", error: "boom again" }) as const,
      });
      await s.runOnce({ jobName: "b" });
      const state = fixture.store.loadJobState("b");
      expect(state?.consecutiveFailures).toBe(2);
      // And the scheduled path is still refused by that re-armed backoff.
      const ran: string[] = [];
      const s2 = build({
        probes: [AC_IDLE],
        invoke: async (job) => {
          ran.push(job.name);
          return done(job.name);
        },
      });
      const tick = await s2.runOnce();
      expect(ran).toEqual(["a"]);
      expect(tick.jobsSkippedNotDue).toBe(1);
    });
  });

  // Boot-only pruning left `fleet_run` growing one row per 60-second tick between restarts — every
  // tick opens a row before admission is even checked, so ~1,440 a day on an enabled fleet and
  // ~43,000 on a gateway up a month, none of them collected until the next restart.
  describe("a run prunes past-retention rows at its own end, not only at boot", () => {
    const staleRun = (): string =>
      fixture.store.openRun({
        startedAt: NOW - 30 * 86_400_000, // 30 days back, well outside a 14-day window
        hostPower: "ac",
        hostIdleMs: 0,
        hostSource: "measured",
        remoteCallBudget: 0,
      });
    const runCount = (id: string): number =>
      (
        fixture.db.query(`SELECT COUNT(*) AS n FROM fleet_run WHERE id = ?`).get(id) as {
          n: number;
        }
      ).n;

    test("a completed run collects them, and does not collect itself", async () => {
      const stale = staleRun();
      const s = build({
        probes: [AC_IDLE],
        invoke: async (job) => done(job.name),
        config: { retentionDays: 14 },
      });
      const summary = await s.runOnce();
      expect(runCount(stale)).toBe(0);
      expect(runRow(requireRunId(summary)).outcome).toBe("completed");
    });

    test("a DEFERRED run collects them too — it opened a row like any other", async () => {
      const stale = staleRun();
      const s = build({
        probes: [ON_BATTERY],
        invoke: async (job) => done(job.name),
        config: { retentionDays: 14 },
      });
      const summary = await s.runOnce();
      expect(summary.outcome).toBe("deferred");
      expect(runCount(stale)).toBe(0);
    });

    test("a run INSIDE the window survives — the prune is a window, not a truncation", async () => {
      const recent = fixture.store.openRun({
        startedAt: NOW - 86_400_000, // yesterday
        hostPower: "ac",
        hostIdleMs: 0,
        hostSource: "measured",
        remoteCallBudget: 0,
      });
      const s = build({
        probes: [AC_IDLE],
        invoke: async (job) => done(job.name),
        config: { retentionDays: 14 },
      });
      await s.runOnce();
      expect(runCount(recent)).toBe(1);
    });
  });
});
