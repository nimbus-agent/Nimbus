// The changed files of indexed Bitbucket pull requests: the diffstat endpoint and its paging signal.

import { PR_FILES_PAGE_SIZE } from "../../prfiles/pr-file-fetch.ts";
import { mapBitbucketPrFiles } from "../../prfiles/pr-file-mapping.ts";
import type { SyncContext } from "../../sync/types.ts";
import { runForgePrFilePassBestEffort } from "../pr-file-pass.ts";
import { asRecord } from "../unknown-record.ts";
import { API_ROOT, SERVICE_ID } from "./api.ts";

/**
 * `/repositories/:workspace/:repo_slug/pullrequests/:id/diffstat` — Bitbucket's PR file-diff
 * endpoint. `pagelen` is Bitbucket's own page-size parameter (GitHub/GitLab both call theirs
 * `per_page`).
 */
export function prDiffstatUrl(repoFull: string, id: number, page: number): string {
  // `split` always yields at least one part.
  const [workspace, ...slug] = repoFull.split("/") as [string, ...string[]];
  const repoSlug = slug.join("/");
  return `${API_ROOT}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(
    repoSlug,
  )}/pullrequests/${String(id)}/diffstat?pagelen=${String(PR_FILES_PAGE_SIZE)}&page=${String(page)}`;
}

/**
 * Bitbucket paginates via a `next` URL in the envelope rather than a full-length page — a short
 * final page can still carry `pagelen` items when the total is an exact multiple, so a length
 * check would be wrong in both directions. Extracted so the pagination signal is testable in
 * isolation from the network.
 */
export function bitbucketDiffstatHasMore(payload: unknown): boolean {
  const rec = asRecord(payload);
  const next = rec?.["next"];
  // `!== ""` matters, and matches how this same envelope field is read for the PR list itself
  // (`ingestPullRequestPage`, in `phases.ts`). An empty `next` is not a page — treating it as one
  // keeps the driver requesting pages to `MAX_PAGES_PER_PR`, so `pagesExhausted` never becomes true
  // and the PR is recorded `truncated`. Truncated PRs are excluded from negation entirely, so a PR
  // whose files we hold IN FULL would be permanently unanswerable: still fail-closed, but the
  // coverage is lost silently.
  return typeof next === "string" && next !== "";
}

/** Bitbucket PRs key as `<repoFull>#<id>`. */
export async function runBitbucketPrFilePassBestEffort(
  ctx: SyncContext,
  auth: string,
  now: number,
): Promise<void> {
  await runForgePrFilePassBestEffort(ctx, {
    service: SERVICE_ID,
    separator: "#",
    nowMs: now,
    rateLimitedMessage: "Bitbucket PR diffstat: rate limited (429)",
    request: (repoFull, id, page) =>
      fetch(prDiffstatUrl(repoFull, id, page), {
        headers: { Authorization: auth, Accept: "application/json" },
      }),
    map: (parsed) => ({
      rows: mapBitbucketPrFiles(parsed),
      hasMore: bitbucketDiffstatHasMore(parsed),
    }),
  });
}
