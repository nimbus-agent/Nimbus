import { describe, expect, test } from "bun:test";
import { DEFAULT_FLEET_CONFIG, type NimbusFleetJobToml } from "../config/fleet-toml.ts";
import type { HostActivityProbe } from "../platform/host-activity.ts";
import { FleetScheduler } from "./fleet-scheduler.ts";
import { createFleetRemoteBudget, wrapFleetSynthesisRouter } from "./fleet-synthesis-router.ts";
import {
  AC_IDLE,
  done,
  JOBS,
  requireRunId,
  setupFleetSchedulerTests,
} from "./testing/fleet-scheduler.test-helpers.ts";

const fixture = setupFleetSchedulerTests();
const { build, runRow, recordedBudget } = fixture;

describe("FleetScheduler.runOnce", () => {
  test("a disabled capability refuses even with force", async () => {
    const s = new FleetScheduler({
      store: fixture.store,
      jobs: JOBS,
      config: { ...DEFAULT_FLEET_CONFIG, enabled: true },
      capabilityDisabled: true,
      hostActivity: { probe: async () => AC_IDLE },
      invoke: async (job) => done(job.name),
      now: () => 1,
      // Refused before any run opens, so nothing here reads the budget — the default cap is the
      // honest value rather than a number this test would be implying something about.
      remoteBudget: createFleetRemoteBudget(false, 0),
      enumerate: () => {
        throw new Error("test bug: no enumerator configured");
      },
    });
    await expect(s.runOnce({ force: true })).rejects.toThrow(/org policy/);
    const runs = fixture.db.query(`SELECT COUNT(*) AS n FROM fleet_run`).get() as { n: number };
    expect(runs.n).toBe(0);
  });

  test("a disabled config refuses before it probes anything", async () => {
    let probed = 0;
    const s = new FleetScheduler({
      store: fixture.store,
      jobs: JOBS,
      config: DEFAULT_FLEET_CONFIG, // enabled: false
      capabilityDisabled: false,
      hostActivity: {
        probe: async (): Promise<HostActivityProbe> => {
          probed += 1;
          return AC_IDLE;
        },
      },
      invoke: async (job) => done(job.name),
      now: () => 1,
      // Refused before any run opens, so nothing here reads the budget — the default cap is the
      // honest value rather than a number this test would be implying something about.
      remoteBudget: createFleetRemoteBudget(false, 0),
      enumerate: () => {
        throw new Error("test bug: no enumerator configured");
      },
    });
    await expect(s.runOnce()).rejects.toThrow(/disabled/);
    expect(probed).toBe(0);
  });

  test("records the run's remote spend against its budget", async () => {
    // A REAL `FleetRemoteBudget`, spent through its own `consume()`, not a fake counter. The
    // scheduler's job here is to report what the budget says, and a fake would let the two agree on
    // a contract the real object does not have.
    const budget = createFleetRemoteBudget(true, 4);
    const s = build({
      probes: [AC_IDLE],
      invoke: async (job) => {
        budget.consume(); // this job's brief synthesised through a granted remote provider
        return done(job.name);
      },
      config: { allowRemote: true, remoteCallBudget: 4 },
      remoteBudget: budget,
    });
    const summary = await s.runOnce();
    expect(summary.runId).not.toBeNull();
    expect(runRow(requireRunId(summary)).remote_calls_made).toBe(2); // one per job in JOBS
    expect(recordedBudget(requireRunId(summary))).toBe(4);
  });

  test("two consecutive runs EACH get the full budget — the cap is per RUN, not per process", async () => {
    // `[fleet] remote_call_budget` is documented per run, and `platform/assemble.ts` builds ONE
    // budget for the process, so without the run-boundary reset a cap of 2 would mean two remote
    // calls for the gateway's entire lifetime: run 1 spends both, run 2 gets none, and a machine up
    // for a week gets two in total. Each job here spends until the budget refuses, so the count IS
    // the cap the run actually had.
    const budget = createFleetRemoteBudget(true, 2);
    const s = build({
      probes: [AC_IDLE],
      jobs: [JOBS[0] as NimbusFleetJobToml],
      invoke: async (job) => {
        while (budget.consume());
        return done(job.name);
      },
      config: { allowRemote: true, remoteCallBudget: 2 },
      remoteBudget: budget,
    });
    // Named rather than forced: naming a job is what bypasses the schedule, so the second run is
    // not refused as not-due by the first run's success. `--force` would not have helped here — its
    // scope is host admission, and these probes admit already.
    const first = await s.runOnce({ jobName: "a" });
    const second = await s.runOnce({ jobName: "a" });
    expect(runRow(requireRunId(first)).remote_calls_made).toBe(2);
    // The load-bearing one: without the reset this is 0, and the run row would still claim a budget
    // of 2 it never had.
    expect(runRow(requireRunId(second)).remote_calls_made).toBe(2);
    expect(recordedBudget(requireRunId(second))).toBe(2);
  });

  test("the recorded budget is the EFFECTIVE cap, not the raw config number", async () => {
    // The parser refuses `allow_remote = true` with no budget, but accepts the opposite pairing —
    // so `allow_remote = false, remote_call_budget = 5` is legal config, and
    // `createFleetRemoteBudget` clamps its cap to 0. Recording the config number would have the row
    // claim a budget of 5 on a run that could not spend a single call of it.
    const budget = createFleetRemoteBudget(false, 5);
    const s = build({
      probes: [AC_IDLE],
      invoke: async (job) => done(job.name),
      config: { allowRemote: false, remoteCallBudget: 5 },
      remoteBudget: budget,
    });
    expect(recordedBudget(requireRunId(await s.runOnce()))).toBe(0);
  });

  test("allow_remote = false records 0 because the REAL gate refused, not because nothing is wired", async () => {
    // "0" is the value a missing dep also produces, so the assertion is only worth anything with the
    // real I38 pieces in the loop: a real `createFleetRemoteBudget`, a real
    // `wrapFleetSynthesisRouter`, and a real non-local provider handed to it. The positive control
    // below runs the IDENTICAL harness with `allow_remote = true` and must record 2 — without it,
    // this test would pass for a scheduler that persists a hardcoded zero.
    const remote = { providerId: "anthropic", modelName: "opus", isLocal: false };
    const runWith = async (allowRemote: boolean, cap: number, suffix: string): Promise<number> => {
      const budget = createFleetRemoteBudget(allowRemote, cap);
      const router = wrapFleetSynthesisRouter(
        {
          resolveForSynthesis: async () => remote,
          generateMarkdown: async () => "md",
        },
        budget,
      );
      const s = build({
        probes: [AC_IDLE],
        // Per-arm job NAMES, because both arms share the module-level store: reusing them would
        // leave the second arm's jobs not-due from the first, attempting nothing, and make the
        // positive control read 0 for a reason that has nothing to do with the budget. (Neither
        // `--force` nor a job name fixes that here — `--force` no longer touches the schedule, and
        // a named run would only run one of the two jobs the positive control counts.)
        jobs: JOBS.map((j) => ({ ...j, name: `${j.name}-${suffix}` })),
        invoke: async (job) => {
          // What a fleet job's synthesis does: resolve, then generate if anything was resolved.
          const p = await router.resolveForSynthesis(true);
          if (p !== undefined) await router.generateMarkdown("prompt", p);
          return done(job.name);
        },
        config: { allowRemote, remoteCallBudget: cap },
        remoteBudget: budget,
      });
      return runRow(requireRunId(await s.runOnce())).remote_calls_made;
    };
    expect(await runWith(false, 0, "off")).toBe(0);
    expect(await runWith(true, 4, "on")).toBe(2); // positive control: the same harness DOES count
  });
});
