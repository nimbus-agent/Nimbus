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
 * One watched repo's dependency-bot PR state: `[owner/repo, lastRunMs, lastAttemptMs]`, epoch ms.
 * `lastRunMs` is the last completed run (`null` before the first); `lastAttemptMs` the last try,
 * completed or not. An older cursor's `[repo, lastRunMs]` pair decodes with the attempt at the run.
 */
export type BotPrRun = readonly [repo: string, lastRunMs: number | null, lastAttemptMs: number];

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

/**
 * `[repo, run, attempt]` triples (`run` a finite number or `null`, `attempt` finite) and older
 * `[repo, run]` pairs (attempt = run); any other entry is dropped, and a non-array is `null`. Each time
 * is clamped to `[0, nowMs]`: a time in the future would keep a repo from ever being due.
 */
function decodeBotPrRuns(v: unknown, nowMs: number): BotPrRun[] | null {
  const clamp = (ms: number): number => Math.min(Math.max(ms, 0), nowMs);
  if (!Array.isArray(v)) return null;
  const out: BotPrRun[] = [];
  for (const e of v) {
    if (!Array.isArray(e) || (e.length !== 2 && e.length !== 3)) continue;
    const [repo, run, attemptRaw] = e as [unknown, unknown, unknown];
    if (typeof repo !== "string" || repo === "") continue;
    const runMs = finiteOrNull(run);
    const attempt = e.length === 2 ? runMs : finiteOrNull(attemptRaw);
    if (attempt === null || (runMs === null && run !== null)) continue;
    out.push([repo, runMs === null ? null : clamp(runMs), clamp(attempt)]);
  }
  return out;
}

/**
 * The cursor for a new token, which may be another account's: only what belongs to the watched repositories is kept.
 * The login is looked up again by the next sync. A cursor that cannot be read holds no account and is returned as it is.
 */
export function cursorForNewToken(raw: string | null): string | null {
  const cursor = decodeCursor(raw);
  if (cursor === null) return raw;
  return encodeCursor({
    etag: null,
    login: null,
    snapAt: null,
    reviewsAt: null,
    openPrs: null,
    botPrs: cursor.botPrs,
  });
}

/** `nowMs` bounds the bot-PR pass's times (absent is `Date.now()`). */
export function decodeCursor(
  raw: string | null,
  nowMs: number = Date.now(),
): GithubSyncCursorV1 | null {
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
    botPrs: decodeBotPrRuns(rec["botPrs"], nowMs),
  };
}
