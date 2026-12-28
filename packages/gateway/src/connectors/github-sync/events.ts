// The user events feed: its request URL, its body, and what each event writes.

import type { SyncContext } from "../../sync/types.ts";
import { githubPrExternalId } from "../_lib/github/ids.ts";
import { processPullRequestReviewPayload } from "../_lib/github/reviews.ts";
import { githubIssueExternalId } from "../github-issue-meta.ts";
import { isOlderThanStored } from "../github-stored-age.ts";
import { asRecord, numberField, stringField } from "../unknown-record.ts";
import { upsertFromIssue } from "./issue-row.ts";
import { upsertPr } from "./pr-row.ts";
import { applyTrimmedPrEvent, type FeedEventFacts, isTrimmedPr } from "./row-patch.ts";

export function eventsUrlFor(restRoot: string, login: string): string {
  return `${restRoot}/users/${encodeURIComponent(login)}/events?per_page=${String(GITHUB_EVENTS_PAGE_SIZE)}`;
}

/**
 * A pull request as an event carries it. github.com sends a number and API links only, which must never be
 * written as a record (`applyTrimmedPrEvent`). An Enterprise Server may still send the whole record: written,
 * unless the stored one is newer.
 */
function writeFeedPr(
  ctx: SyncContext,
  repoFull: string,
  pr: Record<string, unknown>,
  facts: FeedEventFacts,
  now: number,
): boolean {
  if (isTrimmedPr(pr)) return applyTrimmedPrEvent(ctx, repoFull, pr, facts, now);
  const num = numberField(pr, "number");
  if (num !== undefined && isOlderThanStored(ctx, githubPrExternalId(repoFull, num), pr)) {
    return false;
  }
  upsertPr(ctx, repoFull, pr, now);
  return true;
}

function processPullRequestPayload(
  ctx: SyncContext,
  fullName: string,
  payload: Record<string, unknown>,
  facts: FeedEventFacts,
  now: number,
): boolean {
  const pr = asRecord(payload["pull_request"]);
  if (pr === undefined) {
    return false;
  }
  return writeFeedPr(ctx, fullName, pr, facts, now);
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
  const num = numberField(issue, "number");
  if (num !== undefined && isOlderThanStored(ctx, githubIssueExternalId(fullName, num), issue)) {
    return false;
  }
  upsertFromIssue(ctx, fullName, issue, now);
  return true;
}

/** `webOrigin` is the instance the feed came from; without it a row is stored without a link. */
export function processEvent(
  ctx: SyncContext,
  ev: Record<string, unknown>,
  now: number,
  webOrigin: string | null = null,
): boolean {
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
  const createdAt = stringField(ev, "created_at");
  if (type === "PullRequestEvent") {
    const facts = { action: stringField(payload, "action"), createdAt, webOrigin };
    return processPullRequestPayload(ctx, fullName, payload, facts, now);
  }
  if (type === "PullRequestReviewEvent") {
    // The action of a review event is about the review: it says nothing of the pull request's state.
    const facts = { action: undefined, createdAt, webOrigin };
    return processPullRequestReviewPayload(ctx, fullName, payload, now, (c, repo, pr, at) => {
      writeFeedPr(c, repo, pr, facts, at);
    });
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
