/**
 * One run's walk over the jobs in scope: admission and the schedule at every unit boundary, then a
 * config-named job's one brief, or a sweep job's window of subjects.
 */

import type { FleetJobSweepToml, NimbusFleetJobToml } from "../../config/fleet-toml.ts";
import type { HostActivityProbe } from "../../platform/host-activity.ts";
import { type AdmissionVerdict, admitFleetRun } from "../fleet-admission.ts";
import type { FleetJobState } from "../fleet-store.ts";
import type { FleetSweepEnumerate, SweepSubject } from "../fleet-sweep-enumerators.ts";
import { sweepParamFor } from "../fleet-sweep-support.ts";
import { selectSweepWindow } from "../fleet-sweep-window.ts";
import type { FleetSchedulerDeps } from "./contract.ts";

/**
 * Whether a job is due: past its backoff, and at least `interval_seconds` since its last SUCCESS.
 *
 * Keyed on `lastSuccessAt`, not `lastAttemptAt`: a job that failed should be retried when its
 * backoff expires, not held off for a full interval on top. A job that has never succeeded is due.
 *
 * Without this the 60-second tick reruns every job every minute — a daily job producing 60 briefs
 * an hour all night, and `interval_seconds` parsed by the config layer and read by nothing.
 */
export function isJobDue(
  job: NimbusFleetJobToml,
  state: FleetJobState | undefined,
  now: number,
): boolean {
  if (state?.backoffUntil != null && state.backoffUntil > now) return false;
  if (state?.lastSuccessAt == null) return true;
  return now - state.lastSuccessAt >= job.intervalSeconds * 1000;
}

/** ONE mutable record every exit reads — see `execute`'s `close`. */
export interface RunTally {
  attempted: number;
  completed: number;
  skippedNotDue: number;
  subjectsInScope: number;
  subjectsAttempted: number;
  subjectsCompleted: number;
}

type SweepJobResult = "succeeded" | "failed" | "yielded";

/** What every job's turn within ONE run shares: its open row, the expiry, the tally, the flags. */
export interface JobWalk {
  readonly runId: string;
  readonly expiresAt: number;
  readonly tally: RunTally;
  readonly force: boolean;
  readonly namedJob: boolean;
}

export function admitProbe(deps: FleetSchedulerDeps, probe: HostActivityProbe): AdmissionVerdict {
  return admitFleetRun(probe, {
    requireAcPower: deps.config.requireAcPower,
    minIdleSeconds: deps.config.minIdleSeconds,
  });
}

/**
 * Re-probe BETWEEN jobs, not only at the start. Stopping at a boundary rather than mid-brief is
 * why the boundary exists: a half-written brief is worse than an absent one. The first job of a
 * run is exempt — `execute` already probed for it — and `--force` skips the check entirely.
 */
async function stillAdmitted(
  deps: FleetSchedulerDeps,
  attempted: number,
  force: boolean,
): Promise<boolean> {
  if (attempted === 0 || force) return true;
  const again = await deps.hostActivity.probe();
  return admitProbe(deps, again).admitted;
}

/**
 * One job's turn. Returns whether it COMPLETED — a failure is isolated, not fatal: a run that
 * aborted on the first bad config line would let one stale entry silence every other brief
 * indefinitely, and overnight nobody notices.
 */
async function runOneJob(
  deps: FleetSchedulerDeps,
  job: NimbusFleetJobToml,
  runId: string,
  expiresAt: number,
): Promise<boolean> {
  const outcome = await deps.invoke(job);
  if (outcome.status !== "done") {
    deps.store.recordJobFailure(job.name, deps.now(), outcome.error);
    return false;
  }
  deps.store.recordBrief({
    runId,
    jobId: job.name,
    subjectKey: job.name,
    agentMethod: `agents.${job.agent}`,
    briefMarkdown: outcome.briefMarkdown,
    findingsJson: outcome.findingsJson,
    synthesisJson: outcome.synthesisJson,
    createdAt: deps.now(),
    expiresAt,
  });
  deps.store.recordJobSuccess(job.name, deps.now());
  return true;
}

/**
 * Enumerate, persist what was found, and select this run's window. `null` means enumeration
 * failed and the failure is already recorded (backoff).
 */
function enumerateWindow(
  deps: FleetSchedulerDeps,
  job: NimbusFleetJobToml,
  sweep: FleetJobSweepToml,
): SweepSubject[] | null {
  const param = sweepParamFor(job.agent, sweep.kind);
  if (param === null) {
    // Unreachable after `checkFleetJob`; recorded rather than thrown so a config that
    // bypassed validation fails one job, not the run.
    deps.store.recordJobFailure(
      job.name,
      deps.now(),
      `agent ${job.agent} cannot sweep ${sweep.kind}`,
    );
    return null;
  }
  let found: ReturnType<FleetSweepEnumerate>;
  try {
    found = deps.enumerate({ kind: sweep.kind, param, pathPrefix: sweep.pathPrefix });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    deps.store.recordJobFailure(job.name, deps.now(), `sweep enumeration failed: ${msg}`);
    return null;
  }
  deps.store.recordSweepEnumeration(job.name, {
    kind: sweep.kind,
    subjectsTotal: found.subjects.length,
    emptyReason: found.emptyReason,
  });
  const cursor = deps.store.loadSweepState(job.name)?.cursor ?? null;
  const byKey = new Map(found.subjects.map((s) => [s.key, s]));
  return selectSweepWindow([...byKey.keys()], cursor, sweep.maxSubjects).flatMap((k) => {
    const s = byKey.get(k);
    return s === undefined ? [] : [s];
  });
}

/** One subject's turn. Unlike `runOneJob`, a failure is NOT a job failure — the window decides that. */
async function runSweepSubject(
  deps: FleetSchedulerDeps,
  job: NimbusFleetJobToml,
  subject: SweepSubject,
  runId: string,
  expiresAt: number,
): Promise<string | null> {
  const outcome = await deps.invoke({
    ...job,
    params: { ...job.params, ...subject.params },
  });
  if (outcome.status !== "done") return outcome.error;
  deps.store.recordBrief({
    runId,
    jobId: job.name,
    subjectKey: subject.key,
    agentMethod: `agents.${job.agent}`,
    briefMarkdown: outcome.briefMarkdown,
    findingsJson: outcome.findingsJson,
    synthesisJson: outcome.synthesisJson,
    createdAt: deps.now(),
    expiresAt,
  });
  return null;
}

/**
 * A sweep job's turn (spec § 7). The cursor advances after EVERY subject, success or failure, so
 * one broken subject cannot pin the rotation. A yield records no success, so the job stays due and
 * resumes from the cursor. The first subject is not re-probed: `runJobsInScope` probed at the job
 * boundary.
 */
async function runSweepJob(
  deps: FleetSchedulerDeps,
  job: NimbusFleetJobToml,
  sweep: FleetJobSweepToml,
  runId: string,
  expiresAt: number,
  tally: RunTally,
  force: boolean,
): Promise<SweepJobResult> {
  const window = enumerateWindow(deps, job, sweep);
  if (window === null) return "failed";
  if (window.length === 0) {
    deps.store.recordJobSuccess(job.name, deps.now());
    return "succeeded";
  }
  tally.subjectsInScope += window.length;
  let succeeded = 0;
  let firstError: string | null = null;
  for (const [i, subject] of window.entries()) {
    if (i > 0 && !(await stillAdmitted(deps, tally.subjectsAttempted, force))) return "yielded";
    tally.subjectsAttempted += 1;
    const error = await runSweepSubject(deps, job, subject, runId, expiresAt); // NOSONAR S9382: one agent run at a time on idle local hardware (the sequential-invoker contract), with admission re-probed between subjects and the rotation cursor advanced after each
    if (error === null) {
      succeeded += 1;
      tally.subjectsCompleted += 1;
    } else {
      firstError ??= error;
    }
    deps.store.advanceSweepCursor(job.name, sweep.kind, subject.key);
  }
  if (succeeded > 0) {
    deps.store.recordJobSuccess(job.name, deps.now());
    return "succeeded";
  }
  deps.store.recordJobFailure(
    job.name,
    deps.now(),
    `all ${String(window.length)} sweep subjects failed; first: ${firstError ?? "unknown"}`,
  );
  return "failed";
}

/**
 * The job walk: every job in scope, in order. Each job passes the same two gates in the same
 * order — host admission, then the schedule — before it gets its turn. Returns `"yielded"` the
 * moment a unit boundary loses admission or a sweep yields part-way, `"completed"` once every job
 * has been seen. It never closes the run row: `execute` does, for every outcome.
 */
export async function runJobsInScope(
  deps: FleetSchedulerDeps,
  jobs: readonly NimbusFleetJobToml[],
  walk: JobWalk,
): Promise<"yielded" | "completed"> {
  const { tally } = walk;
  for (const job of jobs) {
    // Keyed on SUBJECTS attempted: one counter across both job kinds, so admission is re-checked
    // at every unit boundary (a config-named job is one unit).
    if (!(await stillAdmitted(deps, tally.subjectsAttempted, walk.force))) return "yielded";

    // Due check AND backoff, both inside `isJobDue`. NAMING a job (not `--force`) is what
    // overrides the schedule: an owner asking for one job by name has made the decision this
    // check exists to make on their behalf. It overrides neither the capability, nor
    // eligibility, nor I38's budget. `--force` deliberately does NOT reach here — its scope is
    // host admission, and a scheduled tick passes neither flag.
    if (!walk.namedJob && !isJobDue(job, deps.store.loadJobState(job.name), deps.now())) {
      tally.skippedNotDue += 1;
      continue;
    }

    tally.attempted += 1;
    if ((await runDueJob(deps, job, walk)) === "yielded") return "yielded";
  }
  return "completed";
}

/**
 * One due job's turn, after both gates passed. A config-named job is exactly ONE unit of brief
 * production; a sweep job walks its window and is the only kind that can YIELD part-way.
 */
async function runDueJob(
  deps: FleetSchedulerDeps,
  job: NimbusFleetJobToml,
  walk: JobWalk,
): Promise<"yielded" | "ran"> {
  const { tally } = walk;
  if (job.sweep === null) {
    tally.subjectsInScope += 1;
    tally.subjectsAttempted += 1;
    if (await runOneJob(deps, job, walk.runId, walk.expiresAt)) {
      tally.completed += 1;
      tally.subjectsCompleted += 1;
    }
    return "ran";
  }
  const result = await runSweepJob(
    deps,
    job,
    job.sweep,
    walk.runId,
    walk.expiresAt,
    tally,
    walk.force,
  );
  if (result === "yielded") return "yielded";
  if (result === "succeeded") tally.completed += 1;
  return "ran";
}
