/** `fleet run`: one job, now, and what a deferral means. */

import type { FleetRunArgs } from "./args.ts";
import { FLEET_EXIT_CODES } from "./exit-codes.ts";
import type { FleetIpc, FleetRunSummaryShape, OutcomeSink } from "./wire-types.ts";

/**
 * `runId === null` distinguishes an IN-FLIGHT refusal (another run is already going — the
 * scheduler's re-entrancy guard) from a POWER/IDLE refusal (this run opened its own `fleet_run`
 * row, admission then said no): `FleetScheduler.runOnce` only omits the row on the former path.
 * Without this the two read identically as "deferred", and a user who ran `nimbus fleet run` has
 * no way to tell "the machine is busy" from "something else is already running" — one says try
 * again in a minute, the other says wait for that run to finish.
 */
function describeDeferred(runId: string | null): string {
  return runId === null
    ? "deferred: a fleet run is already in flight — wait for it to finish and try again"
    : "deferred: the host is on battery or in use — try again later, or pass --force";
}

export async function runRun(c: FleetIpc, a: FleetRunArgs, sink: OutcomeSink): Promise<number> {
  const summary = (await c.call("fleet.runNow", {
    job: a.job,
    force: a.force,
  })) as FleetRunSummaryShape;

  if (a.json) {
    sink.out(`${JSON.stringify(summary)}\n`);
  } else if (summary.outcome === "deferred") {
    sink.out(`${describeDeferred(summary.runId)}\n`);
  } else {
    sink.out(
      `${summary.outcome}: attempted ${summary.jobsAttempted}, completed ${summary.jobsCompleted}, ` +
        `skipped(not due) ${summary.jobsSkippedNotDue}, unattempted ${summary.jobsUnattempted}\n`,
    );
  }

  switch (summary.outcome) {
    case "completed":
    case "yielded":
      return FLEET_EXIT_CODES.ok;
    case "deferred":
      return FLEET_EXIT_CODES.deferred;
    case "failed":
      return FLEET_EXIT_CODES.failed;
  }
}
