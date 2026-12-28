// The open-work snapshot searches, and the review and bot-PR passes that run after them.

import { RateLimitError, type SyncContext, UnauthenticatedError } from "../../sync/types.ts";
import { githubPrExternalId } from "../_lib/github/ids.ts";
import {
  type GithubOpenPr,
  githubOpenPrsFromHits,
  runGithubReviewPass,
} from "../_lib/github/review-pass.ts";
import { applySnapshot, type SnapshotFetch, snapshotDue } from "../_lib/work-snapshot-run.ts";
import { runGithubBotPrPass } from "../github-bot-prs.ts";
import { githubIssueExternalId, repoFullFromRepositoryUrl } from "../github-issue-meta.ts";
import {
  buildGithubEventHeaders,
  throwGithubRateLimitErrorIfApplicable,
} from "../github-rest-support.ts";
import { isOlderThanStored } from "../github-stored-age.ts";
import type { GithubSyncCursorV1 } from "../github-sync-cursor.ts";
import { fetchSameOriginOnly } from "../same-origin-fetch.ts";
import { asRecord, numberField, stringField } from "../unknown-record.ts";
import { upsertFromIssue } from "./issue-row.ts";
import { upsertPr } from "./pr-row.ts";
import { type GithubBase, SERVICE_ID } from "./row-basics.ts";

/** The three "my open work" relations and their GitHub search qualifiers. */
const GITHUB_SNAPSHOT_SEARCHES = [
  { relation: "assigned", q: "is:open is:issue assignee:@me" },
  { relation: "review_requested", q: "is:open is:pr review-requested:@me" },
  { relation: "authored_open", q: "is:open is:pr author:@me" },
] as const;
const GITHUB_SNAPSHOT_PAGE_SIZE = 100;

/**
 * One search (one page of 100, newest-updated first). Upserts every hit by kind (a `pull_request` key
 * means PR) and returns the external ids. `incomplete_results`, a non-200 or a bad body is partial (a
 * thrown error, so the previous snapshot is kept); more hits than the page is capped, not partial. A
 * hit whose repository cannot be parsed is skipped and counted.
 */
async function githubSnapshotSearch(
  ctx: SyncContext,
  pat: string,
  base: GithubBase,
  q: string,
  signal: AbortSignal,
  onComplete?: (items: readonly unknown[]) => void,
): Promise<SnapshotFetch> {
  await ctx.rateLimiter.acquire("github");
  const url = `${base.restRoot}/search/issues?q=${encodeURIComponent(q)}&per_page=${String(GITHUB_SNAPSHOT_PAGE_SIZE)}&sort=updated&order=desc`;
  const res = await fetchSameOriginOnly(url, {
    headers: buildGithubEventHeaders(pat, null),
    signal,
  });
  const text = await res.text();
  if (res.status === 401) {
    throw new UnauthenticatedError("GitHub search: unauthorized (401)");
  }
  throwGithubRateLimitErrorIfApplicable(ctx, res, "search");
  if (!res.ok) {
    throw new Error(`GitHub search ${String(res.status)}: ${text.slice(0, 200)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new TypeError("GitHub search: invalid JSON");
  }
  const rec = asRecord(parsed);
  const items = rec?.["items"];
  if (rec === undefined || !Array.isArray(items)) {
    throw new TypeError("GitHub search: missing items array");
  }
  if (rec["incomplete_results"] === true) {
    throw new Error("GitHub search: incomplete_results");
  }
  const total = numberField(rec, "total_count");
  const ids: string[] = [];
  let skipped = 0;
  const now = Date.now();
  ctx.writeBatch(() => {
    for (const raw of items) {
      const id = githubSnapshotUpsertHit(ctx, asRecord(raw), now);
      if (id === undefined) skipped += 1;
      else ids.push(id);
    }
  });
  if (skipped > 0) {
    ctx.logger.warn({ service: SERVICE_ID, skipped }, "github snapshot skipped unparseable hits");
  }
  onComplete?.(items);
  return {
    kind: "complete",
    externalIds: ids,
    capped: total !== undefined && total > items.length,
    ...(total === undefined ? {} : { total }),
  };
}

/**
 * Upserts one search hit as an issue or a PR, unless the stored row is newer (the search index lags); returns
 * its external id, or `undefined` to skip it.
 */
function githubSnapshotUpsertHit(
  ctx: SyncContext,
  hit: Record<string, unknown> | undefined,
  now: number,
): string | undefined {
  if (hit === undefined) return undefined;
  const repoUrl = stringField(hit, "repository_url");
  const repoFull = repoUrl === undefined ? undefined : repoFullFromRepositoryUrl(repoUrl);
  const num = numberField(hit, "number");
  if (repoFull === undefined || num === undefined) return undefined;
  if (hit["pull_request"] !== undefined) {
    const prId = githubPrExternalId(repoFull, num);
    if (!isOlderThanStored(ctx, prId, hit)) upsertPr(ctx, repoFull, hit, now);
    return prId;
  }
  const issueId = githubIssueExternalId(repoFull, num);
  if (!isOlderThanStored(ctx, issueId, hit)) upsertFromIssue(ctx, repoFull, hit, now);
  return issueId;
}

/**
 * Runs the three snapshot searches when due and returns the cursor's new `snapAt` (an ATTEMPT, so a
 * failing provider is retried once per interval) plus, when `authored_open` completed, its pull
 * requests for the review pass. Each relation is independent; a rate limit stops the remaining
 * searches rather than waiting out the penalty inside the sync.
 */
async function runGithubSnapshots(
  ctx: SyncContext,
  pat: string,
  base: GithubBase,
  prevSnapAt: number | null,
  intervalMs: number,
  timeoutMs?: number,
): Promise<{ snapAt: number | null; openPrs?: GithubOpenPr[] }> {
  const now = Date.now();
  if (!snapshotDue(prevSnapAt, now, intervalMs, ctx.forced)) return { snapAt: prevSnapAt };
  let limited = false;
  let openPrs: GithubOpenPr[] | undefined;
  for (const { relation, q } of GITHUB_SNAPSHOT_SEARCHES) {
    if (limited) break;
    const onComplete =
      relation === "authored_open"
        ? (items: readonly unknown[]) => {
            openPrs = githubOpenPrsFromHits(items);
          }
        : undefined;
    await applySnapshot(
      ctx,
      SERVICE_ID,
      relation,
      async (signal) => {
        try {
          return await githubSnapshotSearch(ctx, pat, base, q, signal, onComplete);
        } catch (err) {
          if (err instanceof RateLimitError) limited = true;
          throw err;
        }
      },
      timeoutMs,
    );
  }
  return { snapAt: now, ...(openPrs === undefined ? {} : { openPrs }) };
}

/**
 * The snapshot searches, then the review pass on their (or the cursor's) open set, then the bot-PR pass
 * (after them, so the user's own searches always run first; it never throws a rate limit): the cursor's tail.
 */
export async function runSnapshotsAndReviews(
  ctx: SyncContext,
  pat: string,
  base: GithubBase,
  prev: GithubSyncCursorV1 | null,
  intervalMs: number,
  timeoutMs?: number,
): Promise<Pick<GithubSyncCursorV1, "snapAt" | "reviewsAt" | "openPrs" | "botPrs">> {
  const snap = await runGithubSnapshots(
    ctx,
    pat,
    base,
    prev?.snapAt ?? null,
    intervalMs,
    timeoutMs,
  );
  const pass = await runGithubReviewPass(ctx, {
    pat,
    restRoot: base.restRoot,
    freshOpenPrs: snap.openPrs,
    storedOpenPrs: prev?.openPrs ?? null,
    prevReviewsAt: prev?.reviewsAt ?? null,
    intervalMs,
  });
  const botPrs = await runGithubBotPrPass(ctx, { pat, base, prev: prev?.botPrs ?? null, upsertPr });
  return { snapAt: snap.snapAt, ...pass, botPrs };
}
