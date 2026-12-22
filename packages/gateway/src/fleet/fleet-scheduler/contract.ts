/** What a fleet scheduler is given, what one run reports, and the errors it refuses with. */

import type { NimbusFleetJobToml, NimbusFleetToml } from "../../config/fleet-toml.ts";
import type { HostActivity } from "../../platform/host-activity.ts";
import type { FleetInvoker } from "../fleet-invoker.ts";
import type { FleetRunOutcome, FleetStore } from "../fleet-store.ts";
import type { FleetSweepEnumerate } from "../fleet-sweep-enumerators.ts";

/** The local `[fleet] enabled` kill-switch, or the org-policy lockoff (I22). */
export class FleetDisabledError extends Error {}

/**
 * A `jobName` that matches nothing. Deliberately NOT a `FleetDisabledError`: nothing is disabled,
 * the caller mistyped, and a consumer mapping errors to exit codes or RPC codes needs to tell
 * "the owner turned this off" apart from "that job does not exist".
 */
export class FleetJobNotFoundError extends Error {}

/**
 * Thrown by `runOnce` on a scheduler that has been `retire()`d: its config is being replaced, so a
 * new run belongs to the successor. Distinct from `deferred`, which means "try the same scheduler
 * again later" — a retired one never will.
 */
export class FleetReloadingError extends Error {
  constructor(message = "fleet is reloading its config; try again") {
    super(message);
    this.name = "FleetReloadingError";
  }
}

export interface FleetRunSummary {
  /** `null` when no `fleet_run` row was opened — the run was refused before any work began. */
  readonly runId: string | null;
  readonly outcome: FleetRunOutcome;
  readonly jobsAttempted: number;
  readonly jobsCompleted: number;
  /**
   * In scope and did not run, having NOT been classified as not-due — the yield and abandon cases.
   *
   * A job that was simply not scheduled yet is NOT counted here; it is `jobsSkippedNotDue`. The
   * two are different facts and a human acts differently on each: "the fleet was stopped before it
   * got to 2 jobs" is a reason to look at the machine, "2 jobs are not due yet" is the scheduler
   * working exactly as configured. Folding them together makes every ordinary tick on a
   * daily-interval fleet look like a run that gave up — a disclosure failure wearing the shape of
   * a smaller number, which is precisely what this counter exists to avoid.
   *
   * NOTE FOR AN AGGREGATOR: on a `deferred` run this is `jobs.length`, every time. A deferred run
   * is refused BEFORE any job is assessed for dueness, so no job can be classified as not-due and
   * every job in scope genuinely did not run — `jobs.length` is the honest number, not a fallback.
   * The consequence is that this field is not directly comparable across a deferred run and a
   * completed one: averaging the two averages two different meanings. Nothing in this codebase
   * aggregates these rows today; whoever first does must bucket by `outcome`.
   */
  readonly jobsUnattempted: number;
  /** In scope but outside its `interval_seconds` or inside its backoff. Not a failure. */
  readonly jobsSkippedNotDue: number;
  /** Units of brief production selected this run: 1 per due config-named job, the window per sweep. */
  readonly subjectsInScope: number;
  readonly subjectsAttempted: number;
  readonly subjectsCompleted: number;
}

/**
 * `jobName?: string | undefined` rather than `jobName?: string`, because the repo compiles with
 * `exactOptionalPropertyTypes: true` and the RPC caller forwards an optional param straight
 * through (`{ jobName: params.job }`, where `params.job` may legitimately be undefined). The
 * alternative is every caller rebuilding the object conditionally to express "no job named".
 */
export interface FleetRunOptions {
  readonly force?: boolean | undefined;
  readonly jobName?: string | undefined;
}

/**
 * The budget surface the SCHEDULER needs: reset it at the run boundary, then report what the run
 * had and what it spent.
 *
 * Deliberately a STRUCTURAL SUBSET of `FleetRemoteBudget` rather than that type itself, the same
 * technique `SynthesisRouter` uses over `LlmRouter`. `consume()` is the INVOKER's capability —
 * spending is what the wrapped synthesis router does behind I38's two doors — and a scheduler able
 * to spend the fleet's remote budget is a capability nothing needs and no reader would expect. A
 * real `FleetRemoteBudget` satisfies this by structure, so production passes the one instance and
 * the narrowing costs nothing.
 */
export interface FleetRunBudget {
  reset(): void;
  spent(): number;
  remaining(): number;
}

export interface FleetSchedulerDeps {
  readonly store: FleetStore;
  readonly jobs: readonly NimbusFleetJobToml[];
  readonly config: NimbusFleetToml;
  /** `EnforcedPolicy.capabilitiesDisabled.has("agent_fleet")`, resolved by the caller (I22). */
  readonly capabilityDisabled: boolean;
  readonly hostActivity: HostActivity;
  readonly invoke: FleetInvoker;
  readonly now: () => number;
  /**
   * The SAME `FleetRemoteBudget` instance the invoker caps against (I38) — production passes the
   * one object `platform/assemble.ts` constructs, so the run boundary this scheduler owns and the
   * spending the invoker does are the same accounting.
   *
   * REQUIRED, and that is the point. It was optional, this call site did not pass it, and both
   * `fleet_run.remote_calls_made` and `remote_call_budget` then recorded numbers that were wrong on
   * every production run. An optional dep whose absence produces a silently wrong PERSISTED value
   * needs a compile error, not a test — the same reasoning `closeRun`'s parameters are required
   * for. A scheduler with no budget to account against is not a thing this type admits: an
   * `allow_remote = false` fleet still has a budget, it is just clamped to 0.
   */
  readonly remoteBudget: FleetRunBudget;
  /**
   * Enumerates a sweep job's subjects (spec § 5). REQUIRED: a scheduler that could not enumerate would
   * silently run no sweep at all, the optional-dep shape PR 1 already paid for once.
   */
  readonly enumerate: FleetSweepEnumerate;
  /** Test seam only. Production leaves it at `DEFAULT_TICK_MS`. */
  readonly tickMs?: number | undefined;
}
