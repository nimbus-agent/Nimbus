import { describe, expect, test } from "bun:test";
import type { NimbusFleetJobToml } from "../config/fleet-toml.ts";
import type { HostActivityProbe } from "../platform/host-activity.ts";
import type { FleetRunBudget } from "./fleet-scheduler.ts";
import type { SweepSubject } from "./fleet-sweep-enumerators.ts";
import {
  done,
  JOBS,
  NOW,
  requireRunId,
  setupFleetSchedulerTests,
} from "./testing/fleet-scheduler.test-helpers.ts";

const fixture = setupFleetSchedulerTests();
const { build } = fixture;

describe("sweep jobs", () => {
  const SWEEP: NimbusFleetJobToml = {
    name: "bus",
    agent: "ownership",
    intervalSeconds: 1,
    params: {},
    digestMinDelta: 1,
    sweep: { kind: "paths", maxSubjects: 2, pathPrefix: null },
  };
  const AC_IDLE: HostActivityProbe = { power: "ac", idleMs: 3_600_000, source: "measured" };
  const BATTERY: HostActivityProbe = { power: "battery", idleMs: 3_600_000, source: "measured" };

  function subjects(...keys: string[]): SweepSubject[] {
    return keys.map((k) => ({ key: `paths:${k}`, params: { path: `/r/${k}` } }));
  }

  function briefKeys(): string[] {
    return (
      fixture.db.query("SELECT subject_key FROM fleet_brief ORDER BY subject_key").all() as Array<{
        subject_key: string;
      }>
    ).map((r) => r.subject_key);
  }

  test("runs the next window, merges the subject param, records subject keys, advances the cursor", async () => {
    const seen: unknown[] = [];
    const s = build({
      probes: [AC_IDLE],
      jobs: [SWEEP],
      enumerate: () => ({ subjects: subjects("a", "b", "c"), emptyReason: null }),
      invoke: async (job) => {
        seen.push(job.params);
        return done(job.name);
      },
    });
    const summary = await s.runOnce();
    expect(seen).toEqual([{ path: "/r/a" }, { path: "/r/b" }]);
    expect(briefKeys()).toEqual(["paths:a", "paths:b"]);
    expect(fixture.store.loadSweepState("bus")).toMatchObject({
      cursor: "paths:b",
      subjectsTotal: 3,
    });
    expect(summary).toMatchObject({
      subjectsInScope: 2,
      subjectsAttempted: 2,
      subjectsCompleted: 2,
    });
  });

  test("(red-prove) admission is re-probed between SUBJECTS; a yield resumes from the cursor", async () => {
    let probes = 0;
    const s = build({
      probes: [AC_IDLE, AC_IDLE, BATTERY],
      jobs: [{ ...SWEEP, sweep: { kind: "paths", maxSubjects: 3, pathPrefix: null } }],
      enumerate: () => ({ subjects: subjects("a", "b", "c"), emptyReason: null }),
      invoke: async (job) => done(job.name),
      onProbe: () => {
        probes += 1;
      },
    });
    const first = await s.runOnce();
    expect(first.outcome).toBe("yielded");
    expect(briefKeys()).toEqual(["paths:a", "paths:b"]);
    expect(fixture.store.loadJobState("bus")?.lastSuccessAt ?? null).toBeNull(); // still due
    expect(probes).toBe(3);

    const resumed = build({
      probes: [AC_IDLE],
      jobs: [{ ...SWEEP, sweep: { kind: "paths", maxSubjects: 1, pathPrefix: null } }],
      enumerate: () => ({ subjects: subjects("a", "b", "c"), emptyReason: null }),
      invoke: async (job) => done(job.name),
    });
    await resumed.runOnce();
    expect(briefKeys()).toEqual(["paths:a", "paths:b", "paths:c"]);
  });

  test("a failed subject advances the cursor and does not back off the job", async () => {
    const s = build({
      probes: [AC_IDLE],
      jobs: [SWEEP],
      enumerate: () => ({ subjects: subjects("a", "b"), emptyReason: null }),
      invoke: async (job) =>
        job.params["path"] === "/r/a" ? { status: "failed", error: "boom" } : done(job.name),
    });
    const summary = await s.runOnce();
    expect(fixture.store.loadSweepState("bus")?.cursor).toBe("paths:b");
    expect(fixture.store.loadJobState("bus")?.backoffUntil ?? null).toBeNull();
    expect(summary).toMatchObject({ subjectsAttempted: 2, subjectsCompleted: 1, jobsCompleted: 1 });
  });

  test("every subject failing backs the job off", async () => {
    const s = build({
      probes: [AC_IDLE],
      jobs: [SWEEP],
      enumerate: () => ({ subjects: subjects("a", "b"), emptyReason: null }),
      invoke: async () => ({ status: "failed", error: "boom" }),
    });
    await s.runOnce();
    expect(fixture.store.loadJobState("bus")?.consecutiveFailures).toBe(1);
    expect(fixture.store.loadJobState("bus")?.lastError).toMatch(/all 2 sweep subjects failed/);
  });

  test("an enumeration that throws backs the job off", async () => {
    const s = build({
      probes: [AC_IDLE],
      jobs: [SWEEP],
      enumerate: () => {
        throw new Error("bad config");
      },
      invoke: async (job) => done(job.name),
    });
    await s.runOnce();
    expect(fixture.store.loadJobState("bus")?.lastError).toMatch(
      /sweep enumeration failed: bad config/,
    );
  });

  test("an EMPTY enumeration is success with its reason recorded, not a failure", async () => {
    const s = build({
      probes: [AC_IDLE],
      jobs: [SWEEP],
      enumerate: () => ({
        subjects: [],
        emptyReason: "no git-aware filesystem roots are configured",
      }),
      invoke: async (job) => done(job.name),
    });
    await s.runOnce();
    expect(fixture.store.loadJobState("bus")?.lastSuccessAt).toBe(NOW);
    expect(fixture.store.loadSweepState("bus")).toMatchObject({
      subjectsTotal: 0,
      emptyReason: "no git-aware filesystem roots are configured",
    });
  });

  test("the I38 budget is reset ONCE per run, not per subject", async () => {
    let resets = 0;
    const budget: FleetRunBudget = {
      reset: () => {
        resets += 1;
      },
      spent: () => 0,
      remaining: () => 0,
    };
    const s = build({
      probes: [AC_IDLE],
      jobs: [{ ...SWEEP, sweep: { kind: "paths", maxSubjects: 3, pathPrefix: null } }],
      enumerate: () => ({ subjects: subjects("a", "b", "c"), emptyReason: null }),
      invoke: async (job) => done(job.name),
      remoteBudget: budget,
    });
    await s.runOnce();
    expect(resets).toBe(1);
  });

  test("a config-named job counts as ONE subject on the run row", async () => {
    const [first] = JOBS;
    if (first === undefined) throw new Error("test bug: JOBS is empty");
    const s = build({ probes: [AC_IDLE], jobs: [first], invoke: async (j) => done(j.name) });
    const summary = await s.runOnce();
    const row = fixture.db
      .query(
        "SELECT subjects_in_scope, subjects_attempted, subjects_completed FROM fleet_run WHERE id = ?",
      )
      .get(requireRunId(summary)) as Record<string, number>;
    expect(row).toEqual({ subjects_in_scope: 1, subjects_attempted: 1, subjects_completed: 1 });
  });
});
