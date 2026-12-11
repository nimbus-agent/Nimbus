import type { Database } from "bun:sqlite";

import { listCommentRows, listReviewRows, type ReviewChildRow } from "../index/item-children.ts";
import { reviewReplyTargetId } from "../index/review-comment-id.ts";

/**
 * `items.reviews` (Phase 8.5, reviews you receive): the reviews, verdicts and comments the index holds for
 * one pull request. A read of the local index only: no model, no forge, no egress row.
 */

type Entry = {
  id: string;
  authorId: string | null;
  authorName: string | null;
  state: string | null;
  kind: string | null;
  path: string | null;
  line: number | null;
  inReplyTo: string | null;
  body: string | null;
  url: string | null;
  modifiedAt: number;
};

const STATES = new Set(["approved", "changes_requested", "commented", "dismissed"]);

function metaOf(raw: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(raw);
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);

function normaliseState(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.toLowerCase();
  return STATES.has(s) ? s : null;
}

/** `inReplyTo` is the parent comment's item id: another entry's `id` (`reviewReplyTargetId`). */
function toEntry(row: ReviewChildRow, service: string, prExternalId: string): Entry {
  const m = metaOf(row.metadata);
  const isComment = row.type === "review_comment";
  const line = m["line"];
  return {
    id: row.id,
    authorId: row.authorId,
    authorName: strOrNull(m["author_name"]),
    state: isComment ? null : normaliseState(m["state"]),
    kind: isComment ? strOrNull(m["kind"]) : null,
    path: strOrNull(m["path"]),
    line: typeof line === "number" && Number.isFinite(line) ? line : null,
    inReplyTo: reviewReplyTargetId(service, prExternalId, m["in_reply_to"]),
    body: row.body,
    url: row.url,
    modifiedAt: row.modifiedAt,
  };
}

export function readItemReviews(db: Database, id: string): unknown {
  const row = db
    .query<
      { id: string; service: string; title: string; url: string | null; externalId: string },
      [string]
    >(
      "SELECT id, service, title, url, external_id AS externalId FROM item WHERE id = ? AND type = 'pr'",
    )
    .get(id);
  if (row === null) return { found: false };
  const { externalId, ...pr } = row;
  const entry = (r: ReviewChildRow): Entry => toEntry(r, pr.service, externalId);
  const reviews = listReviewRows(db, pr.service, pr.id);
  const comments = listCommentRows(db, pr.service, pr.id);
  return {
    found: true,
    pr,
    reviews: reviews.rows.map(entry),
    reviewsTruncated: reviews.truncated,
    comments: comments.rows.map(entry),
    truncated: comments.truncated,
  };
}
