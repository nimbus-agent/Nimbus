import { reviewCommentExternalId } from "../../../index/review-comment-id.ts";

/** The GitHub connector's sync-cursor prefix; the cursor's `login` is the authenticated user. */
export const GITHUB_CURSOR_PREFIX = "nimbus-ghub1:";

/**
 * GitHub item external ids shared by `github-sync.ts`, the events feed's review writer and the review pass.
 * A child id is its pull request's id plus a suffix, so a review fetched by both writers is one row.
 */

/**
 * The `<repoFull>#<num>` external-id shape shared by `upsertPr` and `fetchOne`. Both MUST derive
 * this from the same source — the API response's own `number` field — so the id `fetchOne`
 * returns can never diverge from the id the row was actually written under (e.g. a caller URL's
 * `/pull/007` vs. the API's normalized `number: 7`).
 */
export function githubPrExternalId(repoFull: string, num: number): string {
  return `${repoFull}#${String(num)}`;
}

export function githubReviewExternalId(repoFull: string, prNum: number, reviewId: number): string {
  return `${repoFull}#${String(prNum)}#review-${String(reviewId)}`;
}

/** A line comment or a conversation comment of a pull request. */
export function githubCommentExternalId(
  repoFull: string,
  prNum: number,
  commentId: number,
): string {
  return reviewCommentExternalId(githubPrExternalId(repoFull, prNum), commentId);
}
