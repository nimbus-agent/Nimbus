/** What each reason is called: one text for the record's block and for the proposals. */

import type { CandidateReason } from "./incident-record-types.ts";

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

/** One line; holds no provider text but a conclusion. "Against: " when it speaks against the deployment. */
export function reasonLine(r: CandidateReason): string {
  const text = textOf(r);
  if (r.code === "marked_unsuccessful" || r.code === "same_commit_as_before") {
    return `Against: ${text}`;
  }
  return text.charAt(0).toUpperCase() + text.slice(1);
}
