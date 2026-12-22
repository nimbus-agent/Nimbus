// The user events feed: its request URL, its body, and what each event writes.

import type { SyncContext } from "../../sync/types.ts";
import { processPullRequestReviewPayload } from "../_lib/github/reviews.ts";
import { asRecord, stringField } from "../unknown-record.ts";
import { upsertFromIssue } from "./issue-row.ts";
import { upsertPr } from "./pr-row.ts";

export function eventsUrlFor(restRoot: string, login: string): string {
  return `${restRoot}/users/${encodeURIComponent(login)}/events?per_page=${String(GITHUB_EVENTS_PAGE_SIZE)}`;
}

function processPullRequestPayload(
  ctx: SyncContext,
  fullName: string,
  payload: Record<string, unknown>,
  now: number,
): boolean {
  const pr = asRecord(payload["pull_request"]);
  if (pr === undefined) {
    return false;
  }
  upsertPr(ctx, fullName, pr, now);
  return true;
}

function processIssuesPayload(
  ctx: SyncContext,
  fullName: string,
  payload: Record<string, unknown>,
  now: number,
): boolean {
  const issue = asRecord(payload["issue"]);
  if (issue === undefined) {
    return false;
  }
  if (issue["pull_request"] !== undefined) {
    return false;
  }
  upsertFromIssue(ctx, fullName, issue, now);
  return true;
}

export function processEvent(ctx: SyncContext, ev: Record<string, unknown>, now: number): boolean {
  const repo = asRecord(ev["repo"]);
  if (repo === undefined) {
    return false;
  }
  const fullName = stringField(repo, "full_name") ?? stringField(repo, "name");
  if (fullName === undefined || fullName === "") {
    return false;
  }
  const type = stringField(ev, "type");
  const payload = asRecord(ev["payload"]);
  if (payload === undefined) {
    return false;
  }
  if (type === "PullRequestEvent") {
    return processPullRequestPayload(ctx, fullName, payload, now);
  }
  if (type === "PullRequestReviewEvent") {
    return processPullRequestReviewPayload(ctx, fullName, payload, now, upsertPr);
  }
  if (type === "IssuesEvent") {
    return processIssuesPayload(ctx, fullName, payload, now);
  }
  return false;
}

export function parseGithubEventsPayload(text: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new TypeError("GitHub events: invalid JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new TypeError("GitHub events: expected array");
  }
  return parsed;
}

/**
 * Single source of truth for the events feed's `per_page`, shared by `eventsUrlFor` (the request)
 * and `syncGithubUserEvents` (the full-page saturation check) so the two can never drift.
 */
export const GITHUB_EVENTS_PAGE_SIZE = 100;
