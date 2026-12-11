import { itemPrimaryKey } from "./item-key.ts";

/**
 * The one `review_comment` external-id shape every forge writes (Phase 8.5 slice 3): the pull request's
 * external id plus `#comment-<n>`, where `n` is the forge's comment id (GitHub's comment id, GitLab's note
 * id, Bitbucket's comment id). The writers derive their ids here, and `items.reviews` maps a stored
 * `in_reply_to` back to its sibling's item id here, so the two cannot drift apart.
 */
export function reviewCommentExternalId(prExternalId: string, commentId: number): string {
  return `${prExternalId}#comment-${String(commentId)}`;
}

/**
 * The item id of the comment a stored `in_reply_to` names, under the pull request `prExternalId` of
 * `service`. Every writer stores a number; a numeric string is accepted too. Anything else is null.
 */
export function reviewReplyTargetId(
  service: string,
  prExternalId: string,
  inReplyTo: unknown,
): string | null {
  let n: number | undefined;
  if (typeof inReplyTo === "number") n = inReplyTo;
  else if (typeof inReplyTo === "string" && /^\d{1,16}$/.test(inReplyTo)) n = Number(inReplyTo);
  if (n === undefined || !Number.isSafeInteger(n) || n < 0) return null;
  return itemPrimaryKey(service, reviewCommentExternalId(prExternalId, n));
}
