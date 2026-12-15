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

/** One watched repo's last completed dependency-bot PR run: `[owner/repo, epoch ms]`. */
export type BotPrRun = readonly [repo: string, lastRunMs: number];

/**
 * `snapAt`: epoch ms of the last "my open work" snapshot ATTEMPT (success or failure), or null.
 * `reviewsAt`: the review pass's own last attempt; `openPrs`: the newest `authored_open` pull requests
 * it works on (`_lib/github/review-pass.ts`), kept so it can run when the snapshot did not.
 * `botPrs`: the bot-PR pass's per-repo last runs (`github-bot-prs.ts`), pruned to the watched set.
 */
export type GithubSyncCursorV1 = {
  etag: string | null;
  login: string | null;
  snapAt: number | null;
  reviewsAt: number | null;
  openPrs: GithubOpenPr[] | null;
  botPrs: BotPrRun[] | null;
};

/**
 * The review pass's and the bot-PR pass's fields are written only once they have a value, so an
 * older cursor's shape is kept (an empty `botPrs` is not written either).
 */
export function encodeCursor({ reviewsAt, openPrs, botPrs, ...c }: GithubSyncCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, {
    ...c,
    ...(reviewsAt === null ? {} : { reviewsAt }),
    ...(openPrs === null ? {} : { openPrs: encodeGithubOpenPrs(openPrs) }),
    ...(botPrs === null || botPrs.length === 0 ? {} : { botPrs }),
  });
}

const finiteOrNull = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

/** `[string, finite number]` pairs; any other entry is dropped, and a non-array is `null`. */
function decodeBotPrRuns(v: unknown): BotPrRun[] | null {
  if (!Array.isArray(v)) return null;
  const out: BotPrRun[] = [];
  for (const e of v) {
    if (!Array.isArray(e) || e.length !== 2) continue;
    const [repo, at] = e as [unknown, unknown];
    const ms = finiteOrNull(at);
    if (typeof repo === "string" && repo !== "" && ms !== null) out.push([repo, ms]);
  }
  return out;
}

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
    botPrs: decodeBotPrRuns(rec["botPrs"]),
  };
}
