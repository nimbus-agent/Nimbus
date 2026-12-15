// The GitHub sync's cursor codec (`nimbus-ghub1:`), moved out of `github-sync.ts` unchanged
// (Phase 12 slice 6) so the baselined sync file has room for the bot-PR pass's call sites.

import { GITHUB_CURSOR_PREFIX } from "./_lib/github/ids.ts";
import {
  decodeGithubOpenPrs,
  encodeGithubOpenPrs,
  type GithubOpenPr,
} from "./_lib/github/review-pass.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";

const CURSOR_PREFIX = GITHUB_CURSOR_PREFIX;

/**
 * `snapAt`: epoch ms of the last "my open work" snapshot ATTEMPT (success or failure), or null.
 * `reviewsAt`: the review pass's own last attempt; `openPrs`: the newest `authored_open` pull requests
 * it works on (`_lib/github/review-pass.ts`), kept so it can run when the snapshot did not.
 */
export type GithubSyncCursorV1 = {
  etag: string | null;
  login: string | null;
  snapAt: number | null;
  reviewsAt: number | null;
  openPrs: GithubOpenPr[] | null;
};

/** The review pass's fields are written only once they have a value, so an older cursor's shape is kept. */
export function encodeCursor({ reviewsAt, openPrs, ...c }: GithubSyncCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, {
    ...c,
    ...(reviewsAt === null ? {} : { reviewsAt }),
    ...(openPrs === null ? {} : { openPrs: encodeGithubOpenPrs(openPrs) }),
  });
}

const finiteOrNull = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

export function decodeCursor(raw: string | null): GithubSyncCursorV1 | null {
  const rec = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  if (rec === null) {
    return null;
  }
  const etag = rec["etag"];
  const login = rec["login"];
  return {
    etag: typeof etag === "string" ? etag : null,
    login: typeof login === "string" && login !== "" ? login : null,
    snapAt: finiteOrNull(rec["snapAt"]),
    reviewsAt: finiteOrNull(rec["reviewsAt"]),
    openPrs: decodeGithubOpenPrs(rec["openPrs"]),
  };
}
