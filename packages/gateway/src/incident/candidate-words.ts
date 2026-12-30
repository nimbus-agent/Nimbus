/** What each reason is called: one text for the record's block and for the proposals. */

import type { CandidateReason } from "./incident-record-types.ts";

export type ReasonWords = {
  /** Holds no provider text but a conclusion. */
  readonly text: string;
  /** It speaks against this deployment. */
  readonly against: boolean;
};

function textOf(r: CandidateReason): string {
  switch (r.code) {
    case "last_before_alert":
      return `the last deployment of its service before the alert, ${String(r.minutes)} min before it`;
    case "earlier_in_window":
      return `${String(r.minutes)} min before the alert`;
    case "alert_during_rollout":
      return "the alert came while it was still rolling out";
    case "new_errors_after_start":
      return `${String(r.total)} new error${r.total === 1 ? "" : "s"} first seen after it started and before the alert`;
    case "ci_run_failed":
      return `its CI run ended as ${r.conclusion}`;
    case "marked_unsuccessful":
      return `it was reported as ${r.conclusion}, so it may not have gone live`;
    case "same_commit_as_before":
      return "it shipped the same commit as the deployment before it";
  }
}

export function reasonWords(r: CandidateReason): ReasonWords {
  return {
    text: textOf(r),
    against: r.code === "marked_unsuccessful" || r.code === "same_commit_as_before",
  };
}
