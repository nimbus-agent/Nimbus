import { reviewCommentExternalId } from "../../../index/review-comment-id.ts";

/** The GitHub connector's sync-cursor prefix; the cursor's `login` is the authenticated user. */
export const GITHUB_CURSOR_PREFIX = "nimbus-ghub1:";

const GITHUB_NAME_RE = /^[\w.-]{1,100}$/;
/** A name that is entirely dots (`.`, `..`, `...`) is a path-traversal segment, not a name. */
const ALL_DOTS_RE = /^\.+$/;

/** One path segment of a repository's name, safe to place in an API path as it is. */
export function isGithubName(name: string): boolean {
  return GITHUB_NAME_RE.test(name) && !ALL_DOTS_RE.test(name);
}

/** `<owner>/<repo>`, both safe to place in an API path as they are. */
export function isGithubRepoFull(repoFull: string): boolean {
  const parts = repoFull.split("/");
  return parts.length === 2 && parts.every(isGithubName);
}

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
