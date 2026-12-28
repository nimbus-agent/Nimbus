import { Database } from "bun:sqlite";
import { beforeEach, expect } from "bun:test";
import type { NimbusFleetJobToml } from "../../config/fleet-toml.ts";
import { DEFAULT_FLEET_CONFIG, type NimbusFleetToml } from "../../config/fleet-toml.ts";
import { FLEET_SUBJECTS_V63_SQL } from "../../index/fleet-subjects-v63-sql.ts";
import { FLEET_V60_SQL } from "../../index/fleet-v60-sql.ts";
import type { HostActivityProbe } from "../../platform/host-activity.ts";
import type { FleetInvoker, FleetJobOutcome } from "../fleet-invoker.ts";
import type { FleetRunSummary } from "../fleet-scheduler.ts";
import { type FleetRunBudget, FleetScheduler } from "../fleet-scheduler.ts";
import { FleetStore } from "../fleet-store.ts";
import type { FleetSweepEnumerate } from "../fleet-sweep-enumerators.ts";
import { createFleetRemoteBudget } from "../fleet-synthesis-router.ts";

export const AC_IDLE: HostActivityProbe = { power: "ac", idleMs: 3_600_000, source: "measured" };
export const ON_BATTERY: HostActivityProbe = {
  power: "battery",
  idleMs: 3_600_000,
  source: "measured",
};

export const JOBS: readonly NimbusFleetJobToml[] = [
  { name: "a", agent: "catchup", intervalSeconds: 1, params: {}, digestMinDelta: 1, sweep: null },
  { name: "b", agent: "ownership", intervalSeconds: 1, params: {}, digestMinDelta: 1, sweep: null },
];

export const NOW = 1_000_000;

export function done(name: string): FleetJobOutcome {
  return {
    status: "done",
    briefMarkdown: `# ${name}`,
    findingsJson: JSON.stringify({ job: name }),
    synthesisJson: null,
  };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Narrows `runId` without an assertion, and fails the test loudly if a run row was expected. */
export function requireRunId(summary: FleetRunSummary): string {
  if (summary.runId === null) throw new Error("expected the run to have opened a fleet_run row");
  return summary.runId;
}

export interface FleetRunRow {
  outcome: string | null;
  jobs_in_scope: number;
  jobs_attempted: number;
  jobs_completed: number;
  jobs_skipped_not_due: number;
  remote_calls_made: number;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupFleetSchedulerTests() {
  let db: Database;

  let store: FleetStore;

  beforeEach(() => {
    db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    db.exec(FLEET_V60_SQL);
    for (const stmt of FLEET_SUBJECTS_V63_SQL) db.exec(stmt);
    store = new FleetStore(db);
  });

  function build(opts: {
    probes: readonly HostActivityProbe[];
    invoke: FleetInvoker;
    jobs?: readonly NimbusFleetJobToml[];
    config?: Partial<NimbusFleetToml>;
    remoteBudget?: FleetRunBudget;
    tickMs?: number;
    onProbe?: () => void;
    enumerate?: FleetSweepEnumerate;
  }): FleetScheduler {
    let i = 0;
    const config: NimbusFleetToml = { ...DEFAULT_FLEET_CONFIG, enabled: true, ...opts.config };
    return new FleetScheduler({
      store,
      jobs: opts.jobs ?? JOBS,
      config,
      capabilityDisabled: false,
      hostActivity: {
        probe: async (): Promise<HostActivityProbe> => {
          opts.onProbe?.();
          // Clamps rather than wrapping: a test that probes more often than it listed should keep
          // seeing the LAST state it described, not silently restart the sequence.
          const p = opts.probes[Math.min(i, opts.probes.length - 1)];
          i += 1;
          if (p === undefined) throw new Error("test bug: no probes configured");
          return p;
        },
      },
      invoke: opts.invoke,
      now: () => NOW,
      // A REAL budget derived from the same config, so a test that says nothing about the budget
      // still gets the one its config implies rather than a stub. Tests that care pass their own.
      remoteBudget:
        opts.remoteBudget ?? createFleetRemoteBudget(config.allowRemote, config.remoteCallBudget),
      enumerate:
        opts.enumerate ??
        (() => {
          throw new Error("test bug: no enumerator configured");
        }),
      ...(opts.tickMs === undefined ? {} : { tickMs: opts.tickMs }),
    });
  }

  function runRow(runId: string): FleetRunRow {
    const row = db
      .query(
        `SELECT outcome, jobs_in_scope, jobs_attempted, jobs_completed, jobs_skipped_not_due,
              remote_calls_made
         FROM fleet_run WHERE id = ?`,
      )
      .get(runId) as FleetRunRow | null;
    if (row === null) throw new Error(`no fleet_run row for ${runId}`);
    return row;
  }

  /** The `remote_call_budget` the run row recorded — what that run actually had available. */
  function recordedBudget(runId: string): number {
    const row = db
      .query(`SELECT remote_call_budget AS b FROM fleet_run WHERE id = ?`)
      .get(runId) as {
      b: number;
    } | null;
    if (row === null) throw new Error(`no fleet_run row for ${runId}`);
    return row.b;
  }

  /**
   * The property the persisted counters exist for: the row alone answers "how many jobs did not get
   * to run", with no access to the config that produced it. Asserted against the SUMMARY's own
   * `jobsUnattempted` so the durable record and the live answer cannot drift apart.
   */
  function expectRowIsSelfDescribing(summary: FleetRunSummary): FleetRunRow {
    const row = runRow(requireRunId(summary));
    expect(row.jobs_in_scope - row.jobs_attempted - row.jobs_skipped_not_due).toBe(
      summary.jobsUnattempted,
    );
    expect(row.jobs_attempted).toBe(summary.jobsAttempted);
    expect(row.jobs_completed).toBe(summary.jobsCompleted);
    expect(row.jobs_skipped_not_due).toBe(summary.jobsSkippedNotDue);
    return row;
  }

  return {
    get db() {
      return db;
    },
    get store() {
      return store;
    },
    build,
    runRow,
    recordedBudget,
    expectRowIsSelfDescribing,
  };
}
