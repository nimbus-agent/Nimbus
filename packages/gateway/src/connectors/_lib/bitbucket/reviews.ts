import { itemPrimaryKey } from "../../../index/item-key.ts";
import { reviewCommentExternalId } from "../../../index/review-comment-id.ts";
import type { SyncContext } from "../../../sync/types.ts";
import { asRecord, numberField, stringField } from "../../unknown-record.ts";
import { bitbucketPrExternalId, normalizeBitbucketUserUuid } from "./pr-upsert.ts";

/**
 * Bitbucket's `reviewer_state` and `review_comment` rows (Phase 8.5 slice 3, "Reviews you receive"),
 * written by the review pass (`review-pass.ts`). Every row carries its pull request as `parentItemId`, so
 * it is written with no `resolve_key` and never competes with its pull request in `items.resolve`.
 *
 * `reviewer_state` metadata uses `number`, never `pr_number`: `syncReviewGraph` builds `repo#n` keys and
 * must never see these rows.
 */

const SERVICE_ID = "bitbucket";

export type BitbucketPr = { readonly repo: string; readonly id: number };

export function bitbucketPrItemId(pr: BitbucketPr): string {
  return itemPrimaryKey(SERVICE_ID, bitbucketPrExternalId(pr.repo, pr.id));
}

export function bitbucketReviewerExternalId(pr: BitbucketPr, uuid: string): string {
  return `${bitbucketPrExternalId(pr.repo, pr.id)}#reviewer-${uuid}`;
}

export function bitbucketCommentExternalId(pr: BitbucketPr, commentId: number): string {
  return reviewCommentExternalId(bitbucketPrExternalId(pr.repo, pr.id), commentId);
}

/** The normalised verdict of a participant; one with neither `approved` nor a verdict `state` has none. */
export function bitbucketParticipantVerdict(p: Record<string, unknown>): string | undefined {
  const state = stringField(p, "state");
  if (state === "changes_requested") return "changes_requested";
  if (state === "approved" || p["approved"] === true) return "approved";
  return undefined;
}

type Who = {
  readonly uuid: string | undefined;
  readonly authorId: string | null;
  readonly name?: string;
};

/** The person behind a Bitbucket `user` object, resolved the way the PR upsert resolves its author. */
function whoIs(ctx: SyncContext, raw: unknown): Who {
  const user = asRecord(raw);
  if (user === undefined) return { uuid: undefined, authorId: null };
  const display = stringField(user, "display_name");
  const nick = stringField(user, "nickname");
  const name = display !== undefined && display !== "" ? display : nick;
  const rawUuid = stringField(user, "uuid");
  const uuid = rawUuid === undefined ? "" : normalizeBitbucketUserUuid(rawUuid);
  const authorId =
    uuid === "" ? null : ctx.resolvePerson({ bitbucketUuid: uuid, displayName: name ?? uuid });
  return {
    uuid: uuid === "" ? undefined : uuid,
    authorId,
    ...(name === undefined || name === "" ? {} : { name }),
  };
}

function timeOf(rec: Record<string, unknown>, keys: readonly string[], fallback: number): number {
  for (const k of keys) {
    const t = Date.parse(stringField(rec, k) ?? "");
    if (Number.isFinite(t)) return t;
  }
  return fallback;
}

function htmlHref(rec: Record<string, unknown>): string | undefined {
  const html = asRecord(asRecord(rec["links"])?.["html"]);
  return html === undefined ? undefined : stringField(html, "href");
}

/**
 * One `participants` entry of the pull request detail as a `reviewer_state` row; `modifiedAt` is its
 * `participated_on`. Returns the external id written, or undefined for a participant with no user or no
 * verdict.
 */
export function upsertReviewerState(
  ctx: SyncContext,
  pr: BitbucketPr,
  prUrl: string | undefined,
  participant: Record<string, unknown>,
  now: number,
): string | undefined {
  const who = whoIs(ctx, participant["user"]);
  const state = bitbucketParticipantVerdict(participant);
  if (who.uuid === undefined || state === undefined) return undefined;
  const externalId = bitbucketReviewerExternalId(pr, who.uuid);
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "reviewer_state",
    externalId,
    title: `Review state on ${pr.repo}#${String(pr.id)}`,
    body: "",
    url: prUrl ?? null,
    canonicalUrl: prUrl ?? null,
    modifiedAt: timeOf(participant, ["participated_on"], now),
    authorId: who.authorId,
    metadata: {
      repo: pr.repo,
      number: pr.id,
      reviewer_id: who.uuid,
      state,
      ...(who.name === undefined ? {} : { author_name: who.name }),
    },
    parentItemId: bitbucketPrItemId(pr),
    pinned: false,
    syncedAt: now,
  });
  return externalId;
}

/**
 * One `/comments` entry as a `review_comment` row: a comment with `inline` is a line comment, any other a
 * conversation comment; `deleted` comments are skipped. Returns the external id written, or undefined.
 */
export function upsertComment(
  ctx: SyncContext,
  pr: BitbucketPr,
  comment: Record<string, unknown>,
  now: number,
): string | undefined {
  const commentId = numberField(comment, "id");
  if (commentId === undefined || comment["deleted"] === true) return undefined;
  const who = whoIs(ctx, comment["user"]);
  const inline = asRecord(comment["inline"]);
  const path = inline === undefined ? undefined : stringField(inline, "path");
  const line =
    inline === undefined ? undefined : (numberField(inline, "to") ?? numberField(inline, "from"));
  const parent = asRecord(comment["parent"]);
  const inReplyTo = parent === undefined ? undefined : numberField(parent, "id");
  const content = asRecord(comment["content"]);
  const externalId = bitbucketCommentExternalId(pr, commentId);
  const url = htmlHref(comment) ?? null;
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "review_comment",
    externalId,
    title: `Comment on ${pr.repo}#${String(pr.id)}`,
    body: content === undefined ? "" : (stringField(content, "raw") ?? ""),
    url,
    canonicalUrl: url,
    modifiedAt: timeOf(comment, ["updated_on", "created_on"], now),
    authorId: who.authorId,
    metadata: {
      repo: pr.repo,
      number: pr.id,
      comment_id: commentId,
      kind: inline === undefined ? "conversation" : "inline",
      ...(path === undefined ? {} : { path }),
      ...(line === undefined ? {} : { line }),
      ...(inReplyTo === undefined ? {} : { in_reply_to: inReplyTo }),
      ...(who.name === undefined ? {} : { author_name: who.name }),
    },
    parentItemId: bitbucketPrItemId(pr),
    pinned: false,
    syncedAt: now,
  });
  return externalId;
}
