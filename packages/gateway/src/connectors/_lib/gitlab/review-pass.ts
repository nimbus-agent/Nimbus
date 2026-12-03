import {
  RateLimitError,
  retryAfterDateFromHeader,
  type SyncContext,
  UnauthenticatedError,
} from "../../../sync/types.ts";
import { nextPageUrl } from "../../link-header.ts";
import { fetchSameOriginOnly } from "../../same-origin-fetch.ts";
import { asRecord, numberField, stringField } from "../../unknown-record.ts";
import {
  createReviewBudget,
  fetchPagesSameOrigin,
  type PageResult,
  REVIEW_PASS_LIMITS,
  type ReviewBudget,
  reconcileChildren,
  reviewPassOrder,
  runReviewPassIsolated,
  trackingBudget,
} from "../review-pass.ts";
import { snapshotDue } from "../work-snapshot-run.ts";
import { GITLAB_OPEN_MR_LIMIT, type GitlabOpenMr } from "./cursor.ts";
import { upsertFromMergeRequestEvent } from "./events.ts";
import {
  type GitlabMr,
  gitlabMrItemId,
  upsertDiscussionNotes,
  upsertReviewerState,
} from "./reviews.ts";

/**
 * The GitLab review pass (Phase 8.5 slice 3, "Reviews you receive"): the reviewers' verdicts and the
 * discussion notes on the owner's open merge requests, each written under its merge request.
 *
 * - **The open set** is listed by the pass itself (`GET /merge_requests?scope=created_by_me&state=opened`,
 *   newest 20) and each listed merge request is upserted as a `pr` row first, through the events feed's own
 *   write path, so a stored field the list payload omits survives (`storedPrFields`). GitLab has no snapshot
 *   pass, so the set is kept in the cursor with each merge request's `fetchedAtMs` for rotation.
 * - **Cadence:** once per snapshot interval, on the cursor's own `reviewsAt`.
 * - **Budget:** `tryAcquire` only, through the shared budget; every page a `GET` with `redirect: "manual"`,
 *   `next` links followed only on the API's own origin. Any error ends the pass, never the sync tick.
 * - **Reconciliation:** only for a merge request whose fetches all completed untruncated. A `/reviewers`
 *   404 (a server without the endpoint) counts as complete for the discussions, but it says nothing about
 *   verdicts the server cannot report, so it reconciles `review_comment` rows only and never deletes a
 *   stored `reviewer_state`.
 */

const SERVICE_ID = "gitlab";
const PAGE_SIZE = 100;
/** One request's deadline (headers and body), so a stalled API cannot hold a scheduler slot. */
const REQUEST_TIMEOUT_MS = 15_000;
const MR_REF_RE = /^(.+)!(\d+)$/;

type ListedMr = { readonly rec: Record<string, unknown>; readonly open: GitlabOpenMr };

/** One `/merge_requests` list entry; its repo path comes from `references.full`, which ends `!<iid>`. */
function parseListedMr(raw: unknown): ListedMr | undefined {
  const rec = asRecord(raw);
  const iid = rec === undefined ? undefined : numberField(rec, "iid");
  const full = asRecord(rec?.["references"]);
  const ref = full === undefined ? undefined : MR_REF_RE.exec(stringField(full, "full") ?? "");
  const path = ref?.[1];
  if (rec === undefined || iid === undefined || path === undefined) return undefined;
  if (Number(ref?.[2]) !== iid || !/^[\w./-]{1,200}$/.test(path)) return undefined;
  const updated = Date.parse(stringField(rec, "updated_at") ?? "");
  return {
    rec,
    open: { path, iid, updatedAtMs: Number.isFinite(updated) ? updated : 0, fetchedAtMs: null },
  };
}

function newestFirst(listed: ListedMr[]): ListedMr[] {
  return listed
    .sort(
      (a, b) =>
        b.open.updatedAtMs - a.open.updatedAtMs ||
        a.open.path.localeCompare(b.open.path) ||
        a.open.iid - b.open.iid,
    )
    .slice(0, GITLAB_OPEN_MR_LIMIT);
}

/**
 * One page of a GitLab list endpoint. Errors carry the endpoint label and status, never a URL or a header;
 * a transport failure (whose message can embed the Vault-stored `api_base`) is replaced by a fixed one.
 */
async function fetchGitlabPage(
  ctx: SyncContext,
  pat: string,
  url: string,
  onNotFound?: () => void,
): Promise<PageResult<Record<string, unknown>>> {
  let res: Response;
  try {
    res = await fetchSameOriginOnly(url, {
      method: "GET",
      headers: { "PRIVATE-TOKEN": pat, Accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new Error("GitLab review pass: request failed");
  }
  if (res.status === 429) {
    const retryAt = retryAfterDateFromHeader(res.headers.get("retry-after"), 60);
    ctx.rateLimiter.penalise(SERVICE_ID, Math.max(1000, retryAt.getTime() - Date.now()));
    throw new RateLimitError(retryAt, "GitLab review pass: rate limited (429)");
  }
  // Ends the pass only (the isolation swallows it): the main sync maps no GitLab status to a credential failure.
  if (res.status === 401) throw new UnauthenticatedError("GitLab review pass: unauthorized (401)");
  if (res.status === 404 && onNotFound !== undefined) {
    onNotFound();
    return { items: [], next: null };
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`GitLab review pass: HTTP ${String(res.status)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new TypeError("GitLab review pass: invalid JSON");
  }
  if (!Array.isArray(parsed)) throw new TypeError("GitLab review pass: not a list");
  const items: Record<string, unknown>[] = [];
  for (const raw of parsed) {
    const rec = asRecord(raw);
    if (rec !== undefined) items.push(rec);
  }
  return { items, next: nextLink(res, url) };
}

/** The `Link: rel="next"` URL, else `x-next-page` applied to the current URL. */
function nextLink(res: Response, current: string): string | null {
  const link = nextPageUrl(res.headers.get("link"));
  if (link !== null) return link;
  const page = res.headers.get("x-next-page");
  if (page === null || !/^\d+$/.test(page)) return null;
  const u = new URL(current);
  u.searchParams.set("page", page);
  return u.toString();
}

type Fetched = { items: Record<string, unknown>[]; complete: boolean };

/** Lists the owner's open merge requests (one page, one token) and upserts each as a `pr` row. */
async function listOpenMrs(
  ctx: SyncContext,
  pat: string,
  apiBase: string,
  webOrigin: string,
  budget: ReviewBudget,
): Promise<GitlabOpenMr[] | null> {
  if (!(await budget.take())) return null;
  const url = `${apiBase}/merge_requests?scope=created_by_me&state=opened&order_by=updated_at&sort=desc&per_page=${String(GITLAB_OPEN_MR_LIMIT)}`;
  const page = await fetchGitlabPage(ctx, pat, url);
  const listed = newestFirst(page.items.map(parseListedMr).filter((m) => m !== undefined));
  const now = Date.now();
  ctx.writeBatch(() => {
    for (const { rec: mr, open } of listed) {
      const author = asRecord(mr["author"]);
      upsertFromMergeRequestEvent({
        ctx,
        pathWithNamespace: open.path,
        iid: open.iid,
        title: stringField(mr, "title") ?? `Merge request !${String(open.iid)}`,
        actionName: stringField(mr, "state") ?? "opened",
        createdAt: stringField(mr, "updated_at") ?? stringField(mr, "created_at"),
        now,
        webOrigin,
        authorUsername: author === undefined ? undefined : stringField(author, "username"),
        authorName: author === undefined ? undefined : stringField(author, "name"),
        mr: {
          state: stringField(mr, "state"),
          createdAt: stringField(mr, "created_at"),
          mergedAt: stringField(mr, "merged_at"),
          sourceBranch: stringField(mr, "source_branch"),
        },
      });
    }
  });
  return listed.map((m) => m.open);
}

/**
 * Fetches and writes one merge request's verdicts and discussion notes; reconciles them when every fetch
 * completed. Returns whether they did (the caller then stamps its `fetchedAtMs`).
 */
async function passOneMr(
  ctx: SyncContext,
  pat: string,
  apiBase: string,
  webOrigin: string,
  mr: GitlabMr,
  budget: ReviewBudget,
): Promise<boolean> {
  const base = `${apiBase}/projects/${encodeURIComponent(mr.path)}/merge_requests/${String(mr.iid)}`;
  let reviewersMissing = false;
  const pages = (path: string, onNotFound?: () => void): Promise<Fetched> =>
    fetchPagesSameOrigin(
      `${base}/${path}?per_page=${String(PAGE_SIZE)}`,
      (url) => fetchGitlabPage(ctx, pat, url, onNotFound),
      budget,
      REVIEW_PASS_LIMITS.pagesPerEndpoint,
    );
  const reviewers = await pages("reviewers", () => {
    reviewersMissing = true;
  });
  const discussions = await pages("discussions");
  const now = Date.now();
  const kept = new Set<string>();
  const complete = reviewers.complete && discussions.complete;
  ctx.writeBatch(() => {
    for (const entry of reviewers.items) {
      const ext = upsertReviewerState(ctx, mr, webOrigin, entry, now);
      if (ext !== undefined) kept.add(ext);
    }
    for (const d of discussions.items) {
      for (const ext of upsertDiscussionNotes(ctx, mr, webOrigin, d, now)) kept.add(ext);
    }
    if (complete) {
      reconcileChildren(
        ctx,
        gitlabMrItemId(mr),
        kept,
        reviewersMissing ? ["review_comment"] : ["reviewer_state", "review_comment"],
      );
    }
  });
  return complete;
}

export type GitlabReviewPassInput = {
  readonly pat: string;
  readonly apiBase: string;
  readonly webOrigin: string;
  /** The cursor's open set, with each merge request's `fetchedAtMs`; undefined when never listed. */
  readonly storedOpenMrs: readonly GitlabOpenMr[] | undefined;
  readonly prevReviewsAt: number | null;
  readonly intervalMs: number;
};

export type GitlabReviewPassResult = {
  /** The cursor's next `reviewsAt`: unchanged when the pass did not start. */
  readonly reviewsAt: number | null;
  /** The cursor's next open set; undefined when it was never listed. */
  readonly openMrs: GitlabOpenMr[] | undefined;
};

const keyOf = (m: { path: string; iid: number }): string => `${m.path}!${String(m.iid)}`;

/**
 * Runs the pass when due, visiting the open set in `reviewPassOrder` (never-fetched and updated first, then
 * the longest-unfetched), so a budget that covers a few merge requests per pass still reaches them all.
 */
export async function runGitlabReviewPass(
  ctx: SyncContext,
  input: GitlabReviewPassInput,
): Promise<GitlabReviewPassResult> {
  const now = Date.now();
  const stored = input.storedOpenMrs?.slice();
  if (!snapshotDue(input.prevReviewsAt, now, input.intervalMs)) {
    return { reviewsAt: input.prevReviewsAt, openMrs: stored };
  }
  let openMrs = stored;
  const stamped = new Map<string, number>();
  let spent = 0;
  await runReviewPassIsolated(SERVICE_ID, ctx.logger, async () => {
    // Everything that can throw runs inside the isolation: a limiter or an index read that throws ends the
    // pass, never the tick.
    const budget = trackingBudget(createReviewBudget(SERVICE_ID, ctx.rateLimiter));
    try {
      const listed = await listOpenMrs(ctx, input.pat, input.apiBase, input.webOrigin, budget);
      if (listed === null) return;
      const fetched = new Map((stored ?? []).map((m) => [keyOf(m), m.fetchedAtMs]));
      openMrs = listed.map((m) => ({ ...m, fetchedAtMs: fetched.get(keyOf(m)) ?? null }));
      for (const mr of reviewPassOrder(openMrs)) {
        try {
          const complete = await passOneMr(
            ctx,
            input.pat,
            input.apiBase,
            input.webOrigin,
            mr,
            budget,
          ); // NOSONAR S9382: one budget, spent in order
          if (complete) stamped.set(keyOf(mr), Date.now());
        } catch (err) {
          // A rate limit or a revoked token ends the pass; any other failure skips this merge request
          // (it is not reconciled) so one bad project cannot starve the rest.
          if (err instanceof RateLimitError || err instanceof UnauthenticatedError) throw err;
          ctx.logger.warn(
            {
              service: SERVICE_ID,
              reviewPass: "mr_skipped",
              err: err instanceof Error ? err.message : "unknown",
            },
            "review pass skipped one merge request",
          );
        }
        if (budget.dry) break;
      }
    } finally {
      spent = budget.spent;
    }
  });
  return {
    reviewsAt: spent > 0 ? now : input.prevReviewsAt,
    openMrs: openMrs?.map((m) => {
      const at = stamped.get(keyOf(m));
      return at === undefined ? m : { ...m, fetchedAtMs: at };
    }),
  };
}
