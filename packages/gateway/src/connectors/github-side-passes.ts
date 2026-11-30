// The GitHub sync's side passes, run after each events tick (both the 200 and the 304 path): the PR
// changed-file pass (moved here from `github-sync.ts` in Phase 8 S1b, unchanged) and the repo-file pass
// (Phase 8 S1b: CODEOWNERS and catalog-info.yaml of the repos declared services bind).

import { PR_FILES_PAGE_SIZE, runPrFilePass } from "../prfiles/pr-file-fetch.ts";
import { mapGithubPrFiles } from "../prfiles/pr-file-mapping.ts";
import { runRepoFilePass } from "../servicecatalog/repo-file-fetch.ts";
import { RateLimitError, type SyncContext, UnauthenticatedError } from "../sync/types.ts";
import type { ValidGithubBase } from "./github-api-base.ts";
import {
  buildGithubEventHeaders,
  pullFilesUrl,
  throwGithubRateLimitErrorIfApplicable,
} from "./github-rest-support.ts";
import { githubRepoFileFetcher, githubRepoProbe } from "./repo-file-fetchers.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";

const SERVICE_ID = "github";
type GithubBase = ValidGithubBase;

/**
 * Mirrors `runPrDetailEnrichmentBestEffort` exactly — same try/catch, same rethrow of
 * `RateLimitError`, same warn — and is called after BOTH of that function's call sites, including
 * the 304 (unchanged) path: `enrichPrDetail`'s own docstring records that skipping the unchanged
 * path once already drained a backlog at roughly zero on a low-activity account.
 */
async function runPrFilePassBestEffort(
  ctx: SyncContext,
  pat: string,
  now: number,
  base: GithubBase,
): Promise<void> {
  try {
    await runPrFilePass(ctx, {
      service: SERVICE_ID,
      nowMs: now,
      scope: { webOrigin: base.webOrigin },
      fetchPage: async (c, page) => {
        const num = Number(c.externalId.slice(c.externalId.lastIndexOf("#") + 1));
        if (!Number.isFinite(num)) return null;
        const res = await fetchSameOriginOnly(pullFilesUrl(base.restRoot, c.repoFull, num, page), {
          headers: buildGithubEventHeaders(pat, null),
        });
        if (res.status === 401) throw new UnauthenticatedError("GitHub pull files: 401");
        throwGithubRateLimitErrorIfApplicable(ctx, res, "pull files");
        if (!res.ok) return null;
        let parsed: unknown;
        try {
          parsed = JSON.parse(await res.text()) as unknown;
        } catch {
          return null;
        }
        const rows = mapGithubPrFiles(parsed);
        // A full page means there may be another; a short page is the last one.
        return { rows, hasMore: Array.isArray(parsed) && parsed.length === PR_FILES_PAGE_SIZE };
      },
    });
  } catch (err) {
    if (err instanceof RateLimitError) throw err; // honor backoff
    // The 401 thrown by the closure above must reach `sync/scheduler.ts`'s `runJob` catch — the
    // only site that marks the connector `unauthenticated` and tells the user to re-run
    // `nimbus connector auth`. `runPrFilePass` rethrows it out of its per-candidate catch for the
    // same reason; swallowing it HERE would undo that one line later. The cost of propagating is
    // this tick's events cursor, exactly as for `RateLimitError` above — a re-fetch of an
    // idempotent feed, against a connector that otherwise reports healthy while it cannot
    // authenticate.
    if (err instanceof UnauthenticatedError) throw err;
    ctx.logger.warn(
      { service: SERVICE_ID, err: String(err) },
      "PR changed-file pass failed (non-fatal)",
    );
  }
}

/**
 * The repo-file pass (Phase 8 S1b), best effort exactly like the PR changed-file pass above: a rate
 * limit and a 401 propagate (the scheduler honours backoff and marks the connector unauthenticated);
 * anything else warns and the sync goes on. Then the rows of repos no declared service binds any more
 * are dropped.
 */
async function runRepoFilePassBestEffort(
  ctx: SyncContext,
  pat: string,
  now: number,
  base: GithubBase,
): Promise<void> {
  const github = {
    restRoot: base.restRoot,
    pat,
    fetchImpl: (url: string, init?: RequestInit) => fetch(url, init),
    rateLimitCheck: (res: Response) =>
      throwGithubRateLimitErrorIfApplicable(ctx, res, "repository file"),
  };
  try {
    await runRepoFilePass({
      provider: "github",
      due: ctx.repoFileDue(now),
      nowMs: now,
      tryAcquire: () => ctx.rateLimiter.tryAcquire(SERVICE_ID),
      record: (urn, rows) => ctx.recordOwnRepoFiles(urn, rows),
      fetch: githubRepoFileFetcher(github),
      probeRepo: githubRepoProbe(github),
    });
    ctx.pruneUnboundRepoFiles();
  } catch (err) {
    if (err instanceof RateLimitError || err instanceof UnauthenticatedError) throw err;
    ctx.logger.warn({ service: SERVICE_ID, err: String(err) }, "repo-file pass failed (non-fatal)");
  }
}

/** Both side passes, in order; called from both of the events tick's exits. */
export async function runGithubSidePasses(
  ctx: SyncContext,
  pat: string,
  now: number,
  base: GithubBase,
): Promise<void> {
  await runPrFilePassBestEffort(ctx, pat, now, base);
  await runRepoFilePassBestEffort(ctx, pat, now, base);
}
