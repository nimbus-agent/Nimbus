import type { SyncContext } from "../../../sync/types.ts";
import { nextPageUrl } from "../../link-header.ts";
import { asRecord, numberField, stringField } from "../../unknown-record.ts";
import {
  fetchPagesSameOrigin,
  fetchReviewPage,
  type PageResult,
  REVIEW_PASS_LIMITS,
  type ReviewPassRun,
  reconcileChildren,
  reviewPassOrder,
  runReviewPass,
  runRotatingPass,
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
 * - **Budget:** `tryAcquire` only, through the shared budget, and a whole-pass deadline; every page a `GET`
 *   with `redirect: "manual"`, `next` links followed only on the API's own origin. Any error ends the pass,
 *   never the sync tick.
 * - **Rotation:** `runRotatingPass` stamps each visited merge request's `fetchedAtMs` unless a budget stop
 *   cut it short, so a page-capped one rotates instead of starving the rest.
 * - **Reconciliation:** only for a merge request whose fetches all completed untruncated. A `/reviewers`
 *   404 (a server without the endpoint) counts as complete for the discussions, but it says nothing about
 *   verdicts the server cannot report, so it reconciles `review_comment` rows only and never deletes a
 *   stored `reviewer_state`.
 */

const SERVICE_ID = "gitlab";
const PAGE_SIZE = 100;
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
    .toSorted(
      (a, b) =>
        b.open.updatedAtMs - a.open.updatedAtMs ||
        a.open.path.localeCompare(b.open.path) ||
        a.open.iid - b.open.iid,
    )
    .slice(0, GITLAB_OPEN_MR_LIMIT);
}

/** One page of a GitLab list endpoint; the shared fetcher keeps errors free of any URL or header. */
function fetchGitlabPage(
  ctx: SyncContext,
  pat: string,
  url: string,
  signal: AbortSignal,
  onNotFound?: () => void,
): Promise<PageResult<Record<string, unknown>>> {
  return fetchReviewPage(
    ctx,
    {
      label: "GitLab review pass",
      service: SERVICE_ID,
      headers: { "PRIVATE-TOKEN": pat, Accept: "application/json" },
      nextUrl: (res, current) => nextLink(res, current),
      signal,
      ...(onNotFound === undefined ? {} : { onNotFound }),
    },
    url,
  );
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

/**
 * The list entry's `web_url`, only when it is exactly the unencoded browser URL the pass would build from the
 * configured origin and the entry's own reference. `events.ts` warns that a remote-supplied URL could otherwise
 * mint a row at an arbitrary resolve key; one that differs is treated as absent.
 */
function listedWebUrl(mr: Record<string, unknown>, webOrigin: string, open: GitlabOpenMr) {
  const raw = stringField(mr, "web_url");
  return raw === `${webOrigin}/${open.path}/-/merge_requests/${String(open.iid)}` ? raw : undefined;
}

/**
 * Lists the owner's open merge requests (one page, one token) and upserts each as a `pr` row, under the list's
 * own `web_url` so the stored browser URL (and the resolve key derived from it) survives the refresh.
 */
async function listOpenMrs(
  ctx: SyncContext,
  pat: string,
  apiBase: string,
  webOrigin: string,
  run: ReviewPassRun,
): Promise<GitlabOpenMr[] | null> {
  if (!(await run.budget.take())) return null;
  const url = `${apiBase}/merge_requests?scope=created_by_me&state=opened&order_by=updated_at&sort=desc&per_page=${String(GITLAB_OPEN_MR_LIMIT)}`;
  const page = await fetchGitlabPage(ctx, pat, url, run.signal);
  const listed = newestFirst(page.items.map(parseListedMr).filter((m) => m !== undefined));
  const now = Date.now();
  ctx.writeBatch(() => {
    for (const { rec: mr, open } of listed) {
      const webUrl = listedWebUrl(mr, webOrigin, open);
      // Without the list's own browser URL the write would store the constructed fallback as the canonical URL
      // and overwrite a stored row's resolve key, so `items.resolve` by the browser URL would stop finding it.
      // A stored row then stands as it is; only a new one is written with the fallback.
      if (webUrl === undefined && ctx.itemExists(gitlabMrItemId(open))) continue;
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
        ...(webUrl === undefined ? {} : { webUrl }),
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
 * completed.
 */
async function passOneMr(
  ctx: SyncContext,
  pat: string,
  apiBase: string,
  webOrigin: string,
  mr: GitlabMr,
  run: ReviewPassRun,
): Promise<void> {
  const base = `${apiBase}/projects/${encodeURIComponent(mr.path)}/merge_requests/${String(mr.iid)}`;
  let reviewersMissing = false;
  const pages = (path: string, onNotFound?: () => void): Promise<Fetched> =>
    fetchPagesSameOrigin(
      `${base}/${path}?per_page=${String(PAGE_SIZE)}`,
      (url) => fetchGitlabPage(ctx, pat, url, run.signal, onNotFound),
      run.budget,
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
}

export type GitlabReviewPassInput = {
  readonly pat: string;
  readonly apiBase: string;
  readonly webOrigin: string;
  /** The cursor's open set, with each merge request's `fetchedAtMs`; undefined when never listed. */
  readonly storedOpenMrs: readonly GitlabOpenMr[] | undefined;
  readonly prevReviewsAt: number | null;
  readonly intervalMs: number;
  /** The pass deadline; default `REVIEW_PASS_DEADLINE_MS` (tests shorten it). */
  readonly deadlineMs?: number;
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
  if (!snapshotDue(input.prevReviewsAt, now, input.intervalMs, ctx.forced)) {
    return { reviewsAt: input.prevReviewsAt, openMrs: stored };
  }
  let openMrs = stored;
  const stamped = new Map<string, number>();
  const { spent } = await runReviewPass(SERVICE_ID, ctx, input.deadlineMs, async (run) => {
    // Everything that can throw runs inside the isolation: a limiter or an index read that throws ends the
    // pass, never the tick.
    const listed = await listOpenMrs(ctx, input.pat, input.apiBase, input.webOrigin, run);
    if (listed === null) return;
    const fetched = new Map((stored ?? []).map((m) => [keyOf(m), m.fetchedAtMs]));
    openMrs = listed.map((m) => ({ ...m, fetchedAtMs: fetched.get(keyOf(m)) ?? null }));
    await runRotatingPass({
      service: SERVICE_ID,
      logger: ctx.logger,
      run,
      prs: reviewPassOrder(openMrs),
      unit: "mr",
      visit: (mr) => passOneMr(ctx, input.pat, input.apiBase, input.webOrigin, mr, run),
      stamp: (mr, at) => stamped.set(keyOf(mr), at),
    });
  });
  return {
    reviewsAt: spent > 0 ? now : input.prevReviewsAt,
    openMrs: openMrs?.map((m) => {
      const at = stamped.get(keyOf(m));
      return at === undefined ? m : { ...m, fetchedAtMs: at };
    }),
  };
}
