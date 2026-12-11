import { itemPrimaryKey } from "../../../index/item-key.ts";
import type { SyncContext } from "../../../sync/types.ts";
import { asRecord, numberField, stringField } from "../../unknown-record.ts";
import { githubLoginOf, resolveGithubActorPersonId } from "./actor.ts";
import { githubCommentExternalId, githubPrExternalId, githubReviewExternalId } from "./ids.ts";

/**
 * GitHub's `review` and `review_comment` rows (Phase 8.5 slice 3, "Reviews you receive"). Moved out of
 * `github-sync.ts`, which is at its size baseline. Two writers share them: the events feed (the owner's
 * own reviews, `processPullRequestReviewPayload`) and the review pass over the owner's open pull requests
 * (`review-pass.ts`). Every row carries its pull request as `parentItemId`, so it is written with no
 * `resolve_key` and never competes with its pull request in `items.resolve`.
 */

const SERVICE_ID = "github";

function prItemId(repoFull: string, prNum: number): string {
  return itemPrimaryKey(SERVICE_ID, githubPrExternalId(repoFull, prNum));
}

/** Epoch ms of the first parseable ISO field among `keys`, else `fallback`. */
function timeOf(rec: Record<string, unknown>, keys: readonly string[], fallback: number): number {
  for (const k of keys) {
    const raw = stringField(rec, k);
    const t = raw === undefined ? Number.NaN : Date.parse(raw);
    if (Number.isFinite(t)) return t;
  }
  return fallback;
}

/**
 * A review is indexed as its own item rather than as PR metadata: the item
 * upsert replaces `metadata` wholesale (`index/item-store.ts`), so a later
 * `PullRequestEvent` for the same PR would silently erase reviewer data stored
 * there. Separate rows cannot clobber one another.
 *
 * `state` keeps GitHub's raw casing (the pre-review brief upper-cases it; `items.reviews` normalises it).
 * A `PENDING` review is an unsubmitted draft and is never written. Returns whether a row was written.
 */
export function upsertReview(
  ctx: SyncContext,
  repoFull: string,
  review: Record<string, unknown>,
  prNum: number,
  now: number,
): boolean {
  const reviewId = numberField(review, "id");
  if (reviewId === undefined) {
    return false;
  }
  const state = stringField(review, "state");
  if (state?.toUpperCase() === "PENDING") {
    return false;
  }
  const user = asRecord(review["user"]);
  const authorId = resolveGithubActorPersonId(ctx.resolvePerson, user);
  const login = githubLoginOf(user);
  const body = stringField(review, "body");
  const htmlUrl = stringField(review, "html_url");

  ctx.upsertItem({
    service: SERVICE_ID,
    type: "review",
    externalId: githubReviewExternalId(repoFull, prNum, reviewId),
    title: `Review on ${repoFull}#${String(prNum)}`,
    body: body ?? "",
    url: htmlUrl ?? null,
    canonicalUrl: htmlUrl ?? null,
    modifiedAt: timeOf(review, ["submitted_at"], now),
    authorId,
    metadata: {
      repo: repoFull,
      pr_number: prNum,
      review_id: reviewId,
      state: state ?? null,
      ...(login === undefined ? {} : { author_name: login }),
    },
    parentItemId: prItemId(repoFull, prNum),
    pinned: false,
    syncedAt: now,
  });
  return true;
}

/**
 * One `PullRequestReviewEvent` payload of the events feed. The feed is the authenticated user's own
 * activity, so `author_id` here is always the local user — "PRs I reviewed". `upsertPr` is passed in
 * (it lives in `github-sync.ts`, which imports this module).
 */
export function processPullRequestReviewPayload(
  ctx: SyncContext,
  fullName: string,
  payload: Record<string, unknown>,
  now: number,
  upsertPr: (ctx: SyncContext, repoFull: string, pr: Record<string, unknown>, now: number) => void,
): boolean {
  const review = asRecord(payload["review"]);
  const pr = asRecord(payload["pull_request"]);
  if (review === undefined || pr === undefined) {
    return false;
  }
  const num = numberField(pr, "number");
  if (num === undefined) {
    return false;
  }
  // Index the PR too, so the `reviewed` edge targets a titled item rather than a
  // stub: 14 call sites inner-join `item` on `graph_entity.external_id`, and an
  // item-less entity is invisible to all of them.
  upsertPr(ctx, fullName, pr, now);
  return upsertReview(ctx, fullName, review, num, now);
}

export type GithubCommentKind = "inline" | "conversation";

/**
 * A line comment (`GET /pulls/{n}/comments`, `inline`) or a conversation comment (`GET /issues/{n}/comments`,
 * `conversation`) as a `review_comment` row under its pull request. An outdated line comment has `line: null`
 * and falls back to `original_line`; a file-level comment has no line. Returns the external id written, or undefined when the comment has no id.
 */
export function upsertReviewComment(
  ctx: SyncContext,
  repoFull: string,
  prNum: number,
  comment: Record<string, unknown>,
  kind: GithubCommentKind,
  now: number,
): string | undefined {
  const commentId = numberField(comment, "id");
  if (commentId === undefined) return undefined;
  const user = asRecord(comment["user"]);
  const login = githubLoginOf(user);
  const htmlUrl = stringField(comment, "html_url");
  const externalId = githubCommentExternalId(repoFull, prNum, commentId);
  const inline: Record<string, unknown> = {};
  if (kind === "inline") {
    const path = stringField(comment, "path");
    // A comment on a whole file (`subject_type: "file"`) arrives with `line: 1`, which is not a line
    // anyone commented on: it keeps its path and carries no line.
    const onFile = stringField(comment, "subject_type") === "file";
    const line = onFile
      ? undefined
      : (numberField(comment, "line") ?? numberField(comment, "original_line"));
    const inReplyTo = numberField(comment, "in_reply_to_id");
    const reviewId = numberField(comment, "pull_request_review_id");
    if (path !== undefined) inline["path"] = path;
    if (line !== undefined) inline["line"] = line;
    if (inReplyTo !== undefined) inline["in_reply_to"] = inReplyTo;
    if (reviewId !== undefined) inline["review_id"] = reviewId;
  }
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "review_comment",
    externalId,
    title: `Comment on ${repoFull}#${String(prNum)}`,
    body: stringField(comment, "body") ?? "",
    url: htmlUrl ?? null,
    canonicalUrl: htmlUrl ?? null,
    modifiedAt: timeOf(comment, ["updated_at", "created_at"], now),
    authorId: resolveGithubActorPersonId(ctx.resolvePerson, user),
    metadata: {
      repo: repoFull,
      number: prNum,
      comment_id: commentId,
      kind,
      ...inline,
      ...(login === undefined ? {} : { author_name: login }),
    },
    parentItemId: prItemId(repoFull, prNum),
    pinned: false,
    syncedAt: now,
  });
  return externalId;
}
