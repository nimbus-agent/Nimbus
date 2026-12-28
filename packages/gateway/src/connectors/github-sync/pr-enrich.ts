// The pull-detail pass for rows the events feed left without a title or size statistics.

import { RateLimitError, type SyncContext, UnauthenticatedError } from "../../sync/types.ts";
import {
  type GithubRecordAnswer,
  isNotShownStatus,
  readGithubRecord,
} from "../github-record-read.ts";
import { pullDetailUrl } from "../github-rest-support.ts";
import { numberField } from "../unknown-record.ts";
import { upsertPr } from "./pr-row.ts";
import { RecordRetryLater } from "./record-retry.ts";
import { type GithubBase, SERVICE_ID } from "./row-basics.ts";
import { noteRecordNotShown } from "./row-patch.ts";
import type { FallbackPrCandidate } from "./stored-rows.ts";

const MAX_ENRICH_PER_TICK = 10;

/** One read; a 401 and a rate limit throw, and any other failure is `undefined`. */
async function readPrRecord(
  ctx: SyncContext,
  pat: string,
  base: GithubBase,
  c: FallbackPrCandidate,
  fetchImpl: typeof fetch,
): Promise<GithubRecordAnswer | undefined> {
  const url = pullDetailUrl(base.restRoot, c.repoFull, c.num);
  try {
    return await readGithubRecord(ctx, { url, pat, label: "pull detail", fetchImpl });
  } catch (err) {
    if (err instanceof RateLimitError || err instanceof UnauthenticatedError) throw err;
    return undefined;
  }
}

/**
 * Reads the whole record of the pull requests `selectPrEnrichCandidates` names: an event said something
 * changed, or the title, the size statistics or the link is missing. Up to `MAX_ENRICH_PER_TICK` rows,
 * sequentially through the shared rate limiter. A record GitHub does not show is noted on its row; any
 * other failure changes nothing and leaves the row out for an hour (`retry`).
 */
export async function enrichPrDetail(
  ctx: SyncContext,
  pat: string,
  now: number,
  base: GithubBase,
  fetchImpl: typeof fetch = fetch,
  retry: RecordRetryLater = new RecordRetryLater(),
): Promise<number> {
  // Only rows from THIS instance are re-fetched, and the address is built from its API root: a row left
  // over from github.com or another instance must never produce a request with this PAT.
  const select = (limit: number): FallbackPrCandidate[] =>
    ctx.prEnrichCandidates(limit, base.webOrigin, {
      nowMs: now,
      skip: retry.waiting(base.webOrigin, now),
    });
  const candidates = select(MAX_ENRICH_PER_TICK);
  let enriched = 0;
  for (const c of candidates) {
    await ctx.rateLimiter.acquire("github"); // NOSONAR S9382: fail-fast by design - a 401 or a rate limit (both throw below) must stop the pass before the next request is sent
    const answer = await readPrRecord(ctx, pat, base, c, fetchImpl); // NOSONAR S9382: fail-fast by design - this response's 401/rate-limit check decides whether the next request is sent at all
    const pr = answer?.rec;
    if (pr === undefined || numberField(pr, "number") !== c.num) {
      if (answer !== undefined && isNotShownStatus(answer.status)) {
        noteRecordNotShown(ctx, c.externalId, now);
      } else retry.failed(base.webOrigin, c.externalId, now);
      continue;
    }
    upsertPr(ctx, c.repoFull, pr, now);
    enriched += 1;
  }
  const remaining = select(MAX_ENRICH_PER_TICK + 1).length;
  if (remaining > MAX_ENRICH_PER_TICK) {
    ctx.logger.info(
      { service: SERVICE_ID, enriched, remainingAtLeast: MAX_ENRICH_PER_TICK },
      "PR detail enrichment has more candidates queued for the next tick",
    );
  }
  return enriched;
}

/**
 * I-3: shared by both the changed-events path and the 304 (unchanged) path, so a quiet tick still
 * drains the enrichment backlog. `selectPrEnrichCandidates` is newest-first and
 * `MAX_ENRICH_PER_TICK`-capped; before this helper existed, `syncGithubUserEvents` only reached
 * `enrichPrDetail` when the events feed itself changed, so on a low-activity account most ticks
 * returned 304 and the backlog drained at roughly zero.
 */
export async function runPrDetailEnrichmentBestEffort(
  ctx: SyncContext,
  pat: string,
  now: number,
  base: GithubBase,
  retry?: RecordRetryLater,
): Promise<void> {
  try {
    await enrichPrDetail(ctx, pat, now, base, undefined, retry);
  } catch (err) {
    // A rate limit backs the whole sync off; a 401 means the token died since the feed was read.
    if (err instanceof RateLimitError || err instanceof UnauthenticatedError) throw err;
    ctx.logger.warn(
      { service: SERVICE_ID, err: String(err) },
      "PR detail enrichment pass failed (non-fatal)",
    );
  }
}
