/**
 * Shared depth helpers for the ticket connectors (Jira, Linear, Azure DevOps).
 *
 * `status_category` is normalized HERE rather than passed through, because the
 * two platforms disagree on vocabulary and a raw value would force every
 * consumer to branch on service. The platform's own value is preserved
 * alongside it as `status_category_raw`, so normalizing never destroys
 * information.
 */

export type TicketStatusCategory = "todo" | "in_progress" | "done" | "canceled" | "unknown";

/** Bump when a mapper starts writing a key consumers may rely on. Drives `rebody` eligibility. */
export const TICKET_META_VERSION = 2;

const JIRA_STATUS_CATEGORY: Readonly<Record<string, TicketStatusCategory>> = {
  new: "todo",
  indeterminate: "in_progress",
  // Jira folds "Won't Do" / "Canceled" resolutions into `done`; the
  // distinction lives in `fields.resolution`, which the sync does not fetch.
  // So `canceled` is unreachable on Jira by construction, not by omission.
  done: "done",
};

const LINEAR_STATE_TYPE: Readonly<Record<string, TicketStatusCategory>> = {
  backlog: "todo",
  unstarted: "todo",
  started: "in_progress",
  completed: "done",
  canceled: "canceled",
};

/**
 * Linear `ProjectStatusType` (the project's own status, NOT an issue's `WorkflowState.type`).
 * `paused` can only appear on old projects but is mapped; anything else is `unknown`.
 */
const LINEAR_PROJECT_STATUS_TYPE: Readonly<Record<string, TicketStatusCategory>> = {
  backlog: "todo",
  planned: "todo",
  started: "in_progress",
  paused: "in_progress",
  completed: "done",
  canceled: "canceled",
};

/** Azure DevOps' own category of a state. `Resolved` is fixed and not yet confirmed, so it is still open. */
const AZURE_STATE_CATEGORY: Readonly<Record<string, TicketStatusCategory>> = {
  Proposed: "todo",
  InProgress: "in_progress",
  Resolved: "in_progress",
  Completed: "done",
  Removed: "canceled",
};

function lookup(
  table: Readonly<Record<string, TicketStatusCategory>>,
  raw: string | undefined,
): TicketStatusCategory {
  if (raw === undefined || raw === "") {
    return "unknown";
  }
  // An unrecognized value must NOT fall back to the not-started bucket — that
  // reads as "has not begun yet" and would quietly distort every cohort a
  // consumer builds. `unknown` is the honest answer.
  //
  // (The bucket is deliberately not named literally here: Sonar's S1135 reads
  // the bare word as a task marker and files an INFO finding on this comment.)
  return Object.hasOwn(table, raw) ? (table[raw] ?? "unknown") : "unknown";
}

export function normalizeJiraStatusCategory(raw: string | undefined): TicketStatusCategory {
  return lookup(JIRA_STATUS_CATEGORY, raw);
}

export function normalizeLinearStateType(raw: string | undefined): TicketStatusCategory {
  return lookup(LINEAR_STATE_TYPE, raw);
}

/** Maps a Linear project's `status.type`; absent or unrecognised is `unknown` (never open, never closed). */
export function normalizeLinearProjectState(raw: string | undefined): TicketStatusCategory {
  return lookup(LINEAR_PROJECT_STATUS_TYPE, raw);
}

export function normalizeAzureStateCategory(raw: string | undefined): TicketStatusCategory {
  return lookup(AZURE_STATE_CATEGORY, raw);
}

/**
 * Epoch milliseconds from an ISO-8601 string, or `undefined` when the value is
 * absent or unparseable. Never 0 and never NaN: a consumer must be able to
 * tell "no due date" from "due at the epoch".
 */
export function msFromIso(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}
