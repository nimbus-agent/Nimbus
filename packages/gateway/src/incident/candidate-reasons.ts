/**
 * Why a deployment is listed beside an incident, as fixed codes: a pure reading of facts that somebody else found. Each
 * reason rests on a source record; none is a proof, and there is no score.
 */

import type {
  CandidateDeployment,
  CandidateError,
  CandidateReason,
  CiView,
} from "./incident-record-types.ts";
import { sameRevision } from "./same-revision.ts";

export type ReasonFacts = {
  readonly openedAtMs: number;
  readonly deployment: CandidateDeployment;
  /** No deployment of its service in the window started later. */
  readonly newest: boolean;
  /** The deployment before it in the same environment, also outside the window. */
  readonly before: { readonly id: string; readonly sha: string } | null;
  readonly ci: CiView | null;
  readonly errors: { readonly total: number; readonly items: readonly CandidateError[] };
};

/** How a run or a deployment ends that did not succeed, in the words of the tools that report it. */
export const UNSUCCESSFUL: ReadonlySet<string> = new Set([
  "failure",
  "failed",
  "cancelled",
  "canceled",
  "timed_out",
  "startup_failure",
  "error",
]);

const failed = (conclusion: string | null): conclusion is string =>
  conclusion !== null && UNSUCCESSFUL.has(conclusion.toLowerCase());

/** What points at it first, then what speaks against it. */
export function reasonsFor(facts: ReasonFacts): readonly CandidateReason[] {
  const { openedAtMs, deployment, newest, before, ci, errors } = facts;
  const { conclusion, finishedAtMs, minutesBeforeOpen, sha } = deployment;
  const out: CandidateReason[] = [
    { code: newest ? "last_before_alert" : "earlier_in_window", minutes: minutesBeforeOpen },
  ];
  if (finishedAtMs !== null && finishedAtMs > openedAtMs)
    out.push({ code: "alert_during_rollout" });
  if (errors.total > 0) {
    out.push({ code: "new_errors_after_start", total: errors.total, errors: errors.items });
  }
  if (ci !== null && failed(ci.conclusion)) {
    out.push({ code: "ci_run_failed", ciRunId: ci.id, conclusion: ci.conclusion });
  }
  if (failed(conclusion)) out.push({ code: "marked_unsuccessful", conclusion });
  if (before !== null && sameRevision(before.sha, sha)) {
    out.push({ code: "same_commit_as_before", deploymentId: before.id });
  }
  return out;
}
