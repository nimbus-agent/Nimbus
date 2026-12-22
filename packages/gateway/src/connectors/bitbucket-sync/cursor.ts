// The Bitbucket sync cursor: where the repository and pull-request paging stands, plus the review
// pass's own fields, in one wire string.

import {
  type BitbucketReviewCursor,
  decodeBitbucketReviewCursor,
  encodeBitbucketReviewCursor,
} from "../_lib/bitbucket/cursor.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";

const CURSOR_PREFIX = "nimbus-bbkt1:";

export type BitbucketCursorV1 = {
  since: string;
  pendingRepos: string[];
  reposNext: string | null;
  activeRepo: string | null;
  prNext: string | null;
  repositoryPagesExhausted: boolean;
  /** The review pass's own fields (`_lib/bitbucket/review-pass.ts`); kept apart from the phase machine. */
  review?: BitbucketReviewCursor;
};

export function encodeCursor(c: BitbucketCursorV1, review: BitbucketReviewCursor): string {
  const { review: _carried, ...phase } = c;
  return encodeNimbusJsonCursor(CURSOR_PREFIX, {
    ...phase,
    ...encodeBitbucketReviewCursor(review),
  });
}

export function decodeCursor(raw: string | null): BitbucketCursorV1 | null {
  const rec = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  if (rec === null) {
    return null;
  }
  const since = rec["since"];
  if (typeof since !== "string" || since === "") {
    return null;
  }
  const pendingRepos = rec["pendingRepos"];
  const pending: string[] = [];
  if (Array.isArray(pendingRepos)) {
    for (const x of pendingRepos) {
      if (typeof x === "string" && x.includes("/")) {
        pending.push(x);
      }
    }
  }
  const reposNext = rec["reposNext"];
  const activeRepo = rec["activeRepo"];
  const prNext = rec["prNext"];
  const repositoryPagesExhausted = rec["repositoryPagesExhausted"] === true;
  return {
    since,
    pendingRepos: pending,
    reposNext: typeof reposNext === "string" ? reposNext : null,
    activeRepo: typeof activeRepo === "string" ? activeRepo : null,
    prNext: typeof prNext === "string" ? prNext : null,
    repositoryPagesExhausted,
    review: decodeBitbucketReviewCursor(rec),
  };
}
