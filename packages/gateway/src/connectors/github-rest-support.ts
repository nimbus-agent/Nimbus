// GitHub REST helpers shared by `github-sync.ts` and `github-side-passes.ts`. Split out of
// `github-sync.ts` (Phase 8 S1b) so the side passes can use them without an import cycle and the
// baselined sync file does not grow.

import { PR_FILES_PAGE_SIZE } from "../prfiles/pr-file-fetch.ts";
import { RateLimitError, retryAfterDateFromHeader, type SyncContext } from "../sync/types.ts";

export function pullDetailUrl(restRoot: string, repoFull: string, num: number): string {
  return `${restRoot}/repos/${repoFull}/pulls/${String(num)}`;
}

export function pullFilesUrl(
  restRoot: string,
  repoFull: string,
  num: number,
  page: number,
): string {
  return `${restRoot}/repos/${repoFull}/pulls/${String(num)}/files?per_page=${String(
    PR_FILES_PAGE_SIZE,
  )}&page=${String(page)}`;
}

export function buildGithubEventHeaders(pat: string, etag: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    Authorization: `Bearer ${pat}`,
  };
  if (etag !== null && etag !== "") {
    headers["If-None-Match"] = etag;
  }
  return headers;
}

export function throwGithubRateLimitErrorIfApplicable(
  ctx: SyncContext,
  res: Response,
  label: string,
): void {
  if (res.status === 403) {
    const remaining = res.headers.get("x-ratelimit-remaining");
    const retryAfter = res.headers.get("retry-after");
    // GitHub returns 403 OR 429 for secondary (abuse) limits, and documents
    // `retry-after` as an independent signal: a secondary limit can arrive with
    // primary quota still available. Keying only on `remaining === 0` misses
    // every one of those and retries straight into the limit.
    if (remaining === "0" || remaining === null || retryAfter !== null) {
      const retryAt = retryAfterDateFromHeader(retryAfter, 60);
      const ms = Math.max(1000, retryAt.getTime() - Date.now());
      ctx.rateLimiter.penalise("github", ms);
      throw new RateLimitError(retryAt, `GitHub ${label}: rate limited (403)`);
    }
    return;
  }
  if (res.status === 429) {
    const retryAt = retryAfterDateFromHeader(res.headers.get("retry-after"), 60);
    const ms = Math.max(1000, retryAt.getTime() - Date.now());
    ctx.rateLimiter.penalise("github", ms);
    throw new RateLimitError(retryAt, `GitHub ${label}: rate limited (429)`);
  }
}
