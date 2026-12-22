// The pull-detail pass for rows the events feed left without a title or size statistics.

import { RateLimitError, type SyncContext, UnauthenticatedError } from "../../sync/types.ts";
import {
  buildGithubEventHeaders,
  pullDetailUrl,
  throwGithubRateLimitErrorIfApplicable,
} from "../github-rest-support.ts";
import { fetchSameOriginOnly } from "../same-origin-fetch.ts";
import { asRecord } from "../unknown-record.ts";
import { upsertPr } from "./pr-row.ts";
import { type GithubBase, SERVICE_ID } from "./row-basics.ts";

const MAX_ENRICH_PER_TICK = 10;

/**
 * Re-fetches pull-request detail for any indexed `pr` row that either still
 * carries the id-only `PR #<num>` fallback title (the GitHub events feed omits
 * `title` on `PullRequestEvent` payloads) or is missing size statistics
 * (`additions`/`deletions`/`changed_files`/`commits`, which exist only on the
 * single-PR response). Processes up to `MAX_ENRICH_PER_TICK` rows, newest-first,
 * sequentially through the shared rate limiter.
 */
export async function enrichPrDetail(
  ctx: SyncContext,
  pat: string,
  now: number,
  base: GithubBase,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  // Only rows from THIS instance (their `url` is on its web origin) are re-fetched: a row left
  // over from github.com or another instance must never produce a request with this PAT.
  const candidates = ctx.prEnrichCandidates(MAX_ENRICH_PER_TICK, base.webOrigin);
  const headers = buildGithubEventHeaders(pat, null);
  let enriched = 0;
  for (const c of candidates) {
    await ctx.rateLimiter.acquire("github"); // NOSONAR S9382: fail-fast by design - a 401 or a rate limit (both throw below) must stop the pass before the next request is sent
    const detailUrl = pullDetailUrl(base.restRoot, c.repoFull, c.num);
    const res = await fetchSameOriginOnly(detailUrl, { headers }, fetchImpl); // NOSONAR S9382: fail-fast by design - this response's 401/rate-limit check decides whether the next request is sent at all
    if (res.status === 401) {
      throw new UnauthenticatedError("GitHub pull detail: unauthorized (401)");
    }
    throwGithubRateLimitErrorIfApplicable(ctx, res, "pull detail"); // may throw RateLimitError
    if (!res.ok) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await res.text()) as unknown; // NOSONAR S9382: reads this iteration's own response body, inside the deliberately sequential pass above
    } catch {
      continue;
    }
    const pr = asRecord(parsed);
    if (pr === undefined) {
      continue;
    }
    upsertPr(ctx, c.repoFull, pr, now);
    enriched += 1;
  }
  const remaining = ctx.prEnrichCandidates(MAX_ENRICH_PER_TICK + 1, base.webOrigin).length;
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
 * drains the enrichment backlog. `selectPrEnrichCandidates` is `modified_at DESC`-ordered and
 * `MAX_ENRICH_PER_TICK`-capped; before this helper existed, `syncGithubUserEvents` only reached
 * `enrichPrDetail` when the events feed itself changed, so on a low-activity account most ticks
 * returned 304 and the backlog drained at roughly zero.
 */
export async function runPrDetailEnrichmentBestEffort(
  ctx: SyncContext,
  pat: string,
  now: number,
  base: GithubBase,
): Promise<void> {
  try {
    await enrichPrDetail(ctx, pat, now, base);
  } catch (err) {
    if (err instanceof RateLimitError) throw err; // honor backoff
    ctx.logger.warn(
      { service: SERVICE_ID, err: String(err) },
      "PR detail enrichment pass failed (non-fatal)",
    );
  }
}
