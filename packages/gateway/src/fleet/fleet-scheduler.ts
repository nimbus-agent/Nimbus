import type { NimbusFleetJobToml } from "../config/fleet-toml.ts";
import {
  FleetDisabledError,
  FleetJobNotFoundError,
  FleetReloadingError,
  type FleetRunOptions,
  type FleetRunSummary,
  type FleetSchedulerDeps,
} from "./fleet-scheduler/contract.ts";
import { admitProbe, type RunTally, runJobsInScope } from "./fleet-scheduler/job-walk.ts";
import type { FleetRunOutcome } from "./fleet-store.ts";

export {
  FleetDisabledError,
  FleetJobNotFoundError,
  FleetReloadingError,
  type FleetRunBudget,
  type FleetRunOptions,
  type FleetRunSummary,
  type FleetSchedulerDeps,
} from "./fleet-scheduler/contract.ts";
export { isJobDue } from "./fleet-scheduler/job-walk.ts";

/**
 * The `AI_V2_CAPABILITIES` member (`policy/types.ts`) an org policy disables to turn the fleet off
 * gateway-wide (I22). Exported so a test can pin it against that frozen list rather than repeating
 * the string — a typo here would read as "never disabled", which is the direction that fails open.
 */
export const FLEET_CAPABILITY = "agent_fleet";

export const DEFAULT_TICK_MS = 60_000;

export class FleetScheduler {
  private timer: ReturnType<typeof setInterval> | undefined;

  /**
   * Re-entrancy guard. `start()` ticks every 60 s, and a real run — a cold `ownership` plus an
   * `impact` with synthesis — routinely takes minutes. Without this, tick N+1 opens a second
   * `fleet_run`, interleaves its writes with the first, and puts two jobs on the local model at
   * once: the exact concurrency the sequential invoker exists to prevent, reintroduced one level
   * up. It is set and cleared around a single `await` in `runOnce`, so no caller can observe it
   * half-applied, and the `finally` clears it on the throwing path too. `retire()` is the second
   * reader (through `running`, which is set in the same synchronous step).
   */
  private inFlight = false;

  /** The in-flight run, set synchronously with `inFlight` so a same-turn `retire()` finds it. */
  private running: Promise<FleetRunSummary> | undefined;

  private retired = false;
  private retirePromise: Promise<void> | undefined;

  constructor(private readonly deps: FleetSchedulerDeps) {}

  /** A run is in progress now (not merely scheduled). */
  isRunning(): boolean {
    return this.inFlight;
  }

  start(): void {
    if (this.timer !== undefined || this.retired) return;
    // `unref` so a pending tick never holds the process open on its own.
    this.timer = setInterval(
      () => void this.runOnce().catch(() => undefined),
      this.deps.tickMs ?? DEFAULT_TICK_MS,
    );
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Stops the tick, refuses every later `runOnce`, and resolves once any in-flight run has settled.
   * Never rejects: a failing run's rejection belongs to the caller that started it. Idempotent —
   * every call returns the first call's promise. `stop()` stays callable on a retired scheduler.
   */
  retire(): Promise<void> {
    if (this.retirePromise !== undefined) return this.retirePromise;
    this.retired = true;
    this.stop();
    this.retirePromise = (this.running?.catch(() => undefined) ?? Promise.resolve()).then(
      () => undefined,
    );
    return this.retirePromise;
  }

  /**
   * One pass. TWO different bypasses, with two different triggers — they are not interchangeable
   * and neither widens into the other:
   *
   * - NAMING a job (`opts.jobName`) skips the SCHEDULE: both `interval_seconds` and the failure
   *   backoff. A person typing `nimbus fleet run morning-catchup` has asked for that one job, once.
   *   Backoff exists to stop an UNATTENDED loop hammering a failing job; it is not there to refuse
   *   a human's explicit single request. The run still records its outcome, so backoff re-arms for
   *   the scheduled path exactly as before.
   * - `force` skips ADMISSION ONLY — the idle/power checks, which exist to protect the user's
   *   machine and which an owner typing the command is by definition present to override.
   *
   * Neither skips the config kill-switch, the org-policy lockoff, agent eligibility (resolved
   * inside the invoker) or I38's remote budget (enforced by the wrapped synthesis router).
   */
  async runOnce(opts?: FleetRunOptions): Promise<FleetRunSummary> {
    // Ordering mirrors I33: local kill-switch, then org policy, BOTH before any work — so a
    // disabled capability never advertises itself by probing hardware or opening a run row.
    if (!this.deps.config.enabled) {
      throw new FleetDisabledError("fleet is disabled ([fleet] enabled = false)");
    }
    if (this.deps.capabilityDisabled) {
      throw new FleetDisabledError("fleet is disabled by org policy");
    }

    // After the enabled/policy checks so their messages are unchanged, and before the job lookup and
    // the `inFlight` check so a retired scheduler never answers `deferred`.
    if (this.retired) throw new FleetReloadingError();

    const jobName = opts?.jobName;
    const jobs =
      jobName === undefined ? this.deps.jobs : this.deps.jobs.filter((j) => j.name === jobName);
    // Throws rather than running everything: `nimbus fleet run typo` must not become
    // "run every configured job", which is the worst possible reading of a typo.
    if (jobName !== undefined && jobs.length === 0) {
      throw new FleetJobNotFoundError(`no such fleet job: ${jobName}`);
    }

    if (this.inFlight) {
      return {
        runId: null,
        outcome: "deferred",
        jobsAttempted: 0,
        jobsCompleted: 0,
        // Nothing was evaluated for dueness, so nothing can be classified as not-due: every job in
        // scope is genuinely unattempted because another run held the lane.
        jobsUnattempted: jobs.length,
        jobsSkippedNotDue: 0,
        subjectsInScope: 0,
        subjectsAttempted: 0,
        subjectsCompleted: 0,
      };
    }
    this.inFlight = true;
    const run = this.execute(jobs, opts?.force === true, jobName !== undefined);
    this.running = run;
    try {
      return await run;
    } finally {
      this.inFlight = false;
      this.running = undefined;
    }
  }

  private async execute(
    jobs: readonly NimbusFleetJobToml[],
    force: boolean,
    /**
     * True when the caller NAMED a job. Skips the schedule (interval + backoff) for that one run.
     * Deliberately not `force`: the two bypasses have different triggers and different scopes, and
     * a scheduled tick never sets either.
     */
    namedJob: boolean,
  ): Promise<FleetRunSummary> {
    const probe = await this.deps.hostActivity.probe();
    const admitted = admitProbe(this.deps, probe).admitted;

    // The run boundary. `[fleet] remote_call_budget` is PER RUN, and one instance is shared with
    // the invoker for this scheduler generation's lifetime (a config reload builds a new one), so
    // this is the line that makes the key mean what it says. Before `openRun`, so the row records
    // what this run actually HAS. Safe because `runOnce`'s `inFlight` guard serialises every entry
    // path — the tick, `--force` and a named job all reach `execute` only through it — so no reset
    // can land mid-run; across generations, `retire()` waits out the in-flight run.
    this.deps.remoteBudget.reset();

    const startedAt = this.deps.now();
    const runId = this.deps.store.openRun({
      startedAt,
      hostPower: probe.power,
      hostIdleMs: probe.idleMs,
      hostSource: probe.source,
      // What the run HAS, read off the freshly reset budget — not the raw config value. The two
      // differ whenever `allow_remote = false`: `createFleetRemoteBudget` clamps the cap to 0,
      // while the parser happily accepts `remote_call_budget = 5` alongside it (it refuses only the
      // opposite pairing). Recording the config number there would have the row claim a budget the
      // run could not spend a single call of — which is why there is no `?? config.remoteCallBudget`
      // fallback here: a fallback to the wrong number is the false record with a longer fuse.
      remoteCallBudget: this.deps.remoteBudget.remaining(),
    });

    // ONE mutable tally, read by `close` rather than threaded through it as arguments. Every exit
    // (deferred, yielded, failed, completed) then reports the same numbers by construction — three
    // positional counters at four call sites is how one of them ends up stale on one path.
    const tally: RunTally = {
      attempted: 0,
      completed: 0,
      skippedNotDue: 0,
      subjectsInScope: 0,
      subjectsAttempted: 0,
      subjectsCompleted: 0,
    };

    const close = (outcome: FleetRunOutcome): FleetRunSummary => {
      this.deps.store.closeRun(runId, {
        endedAt: this.deps.now(),
        outcome,
        // Written on EVERY exit, the deferred path included — that is the case the row could not
        // previously describe at all: attempted 0, skipped 0, and no record of how many jobs were
        // waiting behind the refusal.
        jobsInScope: jobs.length,
        jobsAttempted: tally.attempted,
        jobsCompleted: tally.completed,
        jobsSkippedNotDue: tally.skippedNotDue,
        remoteCallsMade: this.deps.remoteBudget.spent(),
        subjectsInScope: tally.subjectsInScope,
        subjectsAttempted: tally.subjectsAttempted,
        subjectsCompleted: tally.subjectsCompleted,
      });
      // Prune HERE as well as at boot, and on every exit including `deferred` — because every exit
      // opened a row. `openRun` runs before the admission check, so an enabled fleet writes one
      // `fleet_run` per 60-second tick whether or not any job ran: ~1,440 rows a day, ~43,000 on a
      // gateway up a month, all of them waiting on the next restart to be collected. Same window
      // as the boot prune (`config.retentionDays` is already policy-floored by
      // `assembleFleetRuntime` before the scheduler is constructed), and the same order — runs
      // first, so the FK cascade takes their briefs, then any brief that outlived its own run.
      this.deps.store.pruneRuns(this.deps.now() - this.deps.config.retentionDays * 86_400_000);
      this.deps.store.pruneBriefs(this.deps.now());
      return {
        runId,
        outcome,
        jobsAttempted: tally.attempted,
        jobsCompleted: tally.completed,
        // Not-due jobs are subtracted OUT: they were never going to run this tick, so counting
        // them as unattempted would report an ordinary tick as a run that gave up.
        jobsUnattempted: jobs.length - tally.attempted - tally.skippedNotDue,
        jobsSkippedNotDue: tally.skippedNotDue,
        subjectsInScope: tally.subjectsInScope,
        subjectsAttempted: tally.subjectsAttempted,
        subjectsCompleted: tally.subjectsCompleted,
      };
    };

    if (!admitted && !force) return close("deferred");

    const expiresAt = startedAt + this.deps.config.retentionDays * 86_400_000;

    try {
      // The job walk reports how it ended; the row is closed HERE, inside this `try`, exactly as
      // when the walk was inlined — so a `close("yielded")` that throws still reaches the `failed`
      // path below, and `close("completed")` stays outside it.
      const walked = await runJobsInScope(this.deps, jobs, {
        runId,
        expiresAt,
        tally,
        force,
        namedJob,
      });
      if (walked === "yielded") return close("yielded");
    } catch (err) {
      // The invoker CONTRACT returns `{ status: "failed" }` rather than throwing, so reaching here
      // means something below it broke its contract (or the store did). Close the row as `failed`
      // and rethrow: an abandoned run row keeps `outcome` NULL forever, which reads as "still
      // running" to every consumer and is the one state `nimbus fleet status` cannot recover from.
      // This is also the only writer of the `failed` outcome the schema already allows.
      //
      // Guarded: `close` writes to SQLite and can itself throw (a closed handle, a disk error). If
      // it did, its error would replace `err` and the ACTUAL cause of the run's failure would never
      // be seen — the row would be unclosed either way, so losing the diagnosis buys nothing.
      try {
        close("failed");
      } catch {
        // Deliberately swallowed: `err` below is the failure worth surfacing.
      }
      throw err;
    }

    return close("completed");
  }
}
