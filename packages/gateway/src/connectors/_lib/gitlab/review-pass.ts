import type { SyncContext } from "../../../sync/types.ts";
import { nextPageUrl } from "../../link-header.ts";
import { asRecord, numberField, stringField } from "../../unknown-record.ts";
import {
  fetchPagesSameOrigin,
  fetchReviewJson,
  fetchReviewPage,
  type PageResult,
  REVIEW_PASS_LIMITS,
  type ReviewPageSpec,
  type ReviewPassRun,
  reconcileChildren,
  reviewPassOrder,
  runReviewPass,
  runRotatingPass,
} from "../review-pass.ts";
import { snapshotDue } from "../work-snapshot-run.ts";
import { GITLAB_OPEN_MR_LIMIT, type GitlabOpenMr } from "./cursor.ts";
import { upsertFromMergeRequestEvent } from "./events.ts";
import { isGitlabProjectPath } from "./project-path.ts";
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
 * - **A merge request that left the open set** (merged or closed, often by somebody else, which the owner's
 *   event feed never shows) is read once more, so its stored state does not stay `open`.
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
  if (Number(ref?.[2]) !== iid || !isGitlabProjectPath(path)) return undefined;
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
  return fetchReviewPage(ctx, gitlabPageSpec(pat, signal, onNotFound), url);
}

function gitlabPageSpec(
  pat: string,
  signal: AbortSignal,
  onNotFound: (() => void) | undefined,
): ReviewPageSpec {
  return {
    label: "GitLab review pass",
    service: SERVICE_ID,
    headers: { "PRIVATE-TOKEN": pat, Accept: "application/json" },
    nextUrl: (res, current) => nextLink(res, current),
    signal,
    ...(onNotFound === undefined ? {} : { onNotFound }),
  };
}

function mrApiUrl(apiBase: string, mr: GitlabMr): string {
  return `${apiBase}/projects/${encodeURIComponent(mr.path)}/merge_requests/${String(mr.iid)}`;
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
function listedWebUrl(mr: Record<string, unknown>, webOrigin: string, open: GitlabMr) {
  const raw = stringField(mr, "web_url");
  return raw === `${webOrigin}/${open.path}/-/merge_requests/${String(open.iid)}` ? raw : undefined;
}

/** Writes one merge request resource as its `pr` row, through the events feed's own write path. */
function upsertMrRecord(
  ctx: SyncContext,
  webOrigin: string,
  open: GitlabMr,
  mr: Record<string, unknown>,
  webUrl: string | undefined,
  now: number,
): void {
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

/**
 * Reads one merge request that left the open list and writes its final state: `later` when the budget ran dry
 * before the read, `gone` when the server no longer has it (its row stands).
 */
async function refreshDeparted(
  ctx: SyncContext,
  input: Pick<GitlabReviewPassInput, "pat" | "apiBase" | "webOrigin">,
  open: GitlabMr,
  run: ReviewPassRun,
): Promise<"later" | "gone" | "written"> {
  if (!(await run.budget.take())) return "later";
  const spec = gitlabPageSpec(input.pat, run.signal, () => {});
  const got = await fetchReviewJson(ctx, spec, mrApiUrl(input.apiBase, open));
  const rec = got === null ? undefined : asRecord(got.parsed);
  if (rec === undefined || numberField(rec, "iid") !== open.iid) return "gone";
  // A renamed project answers with another address: the row keeps the one it is found by.
  const webUrl =
    listedWebUrl(rec, input.webOrigin, open) ??
    ctx.itemSource(gitlabMrItemId(open))?.canonicalUrl ??
    undefined;
  upsertMrRecord(ctx, input.webOrigin, open, rec, webUrl, Date.now());
  return "written";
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
): Promise<{ readonly open: GitlabOpenMr[]; readonly written: number } | null> {
  if (!(await run.budget.take())) return null;
  const url = `${apiBase}/merge_requests?scope=created_by_me&state=opened&order_by=updated_at&sort=desc&per_page=${String(GITLAB_OPEN_MR_LIMIT)}`;
  const page = await fetchGitlabPage(ctx, pat, url, run.signal);
  const listed = newestFirst(page.items.map(parseListedMr).filter((m) => m !== undefined));
  const now = Date.now();
  let written = 0;
  ctx.writeBatch(() => {
    for (const { rec: mr, open } of listed) {
      const webUrl = listedWebUrl(mr, webOrigin, open);
      // Without the list's own browser URL the write would store the constructed one, which could differ from
      // the URL a stored row resolves by. A stored row then stands as it is; only a new one is written.
      if (webUrl === undefined && ctx.itemExists(gitlabMrItemId(open))) continue;
      upsertMrRecord(ctx, webOrigin, open, mr, webUrl, now);
      written += 1;
    }
  });
  return { open: listed.map((m) => m.open), written };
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
  const base = mrApiUrl(apiBase, mr);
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
  /** Merge request rows written. */
  readonly upserted: number;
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
    return { reviewsAt: input.prevReviewsAt, openMrs: stored, upserted: 0 };
  }
  let openMrs = stored;
  let upserted = 0;
  const stamped = new Map<string, number>();
  const { spent } = await runReviewPass(SERVICE_ID, ctx, input.deadlineMs, async (run) => {
    // Everything that can throw runs inside the isolation: a limiter or an index read that throws ends the
    // pass, never the tick.
    const listed = await listOpenMrs(ctx, input.pat, input.apiBase, input.webOrigin, run);
    if (listed === null) return;
    const fetched = new Map((stored ?? []).map((m) => [keyOf(m), m.fetchedAtMs]));
    const open = listed.open.map((m) => ({ ...m, fetchedAtMs: fetched.get(keyOf(m)) ?? null }));
    upserted = listed.written;
    const isOpen = new Set(open.map(keyOf));
    let departed = (stored ?? []).filter((m) => !isOpen.has(keyOf(m)));
    // Kept in the set until read, so a pass that stops early tries them again; first, so the longest waiting is next.
    openMrs = [...departed, ...open];
    await runRotatingPass({
      service: SERVICE_ID,
      logger: ctx.logger,
      run,
      prs: departed.slice(),
      unit: "mr",
      visit: async (mr) => {
        const result = await refreshDeparted(ctx, input, mr, run);
        if (result === "later") return;
        if (result === "written") upserted += 1;
        departed = departed.filter((m) => m !== mr);
        openMrs = [...departed, ...open];
      },
      stamp: () => {},
    });
    await runRotatingPass({
      service: SERVICE_ID,
      logger: ctx.logger,
      run,
      prs: reviewPassOrder(open),
      unit: "mr",
      visit: (mr) => passOneMr(ctx, input.pat, input.apiBase, input.webOrigin, mr, run),
      stamp: (mr, at) => stamped.set(keyOf(mr), at),
    });
  });
  return {
    reviewsAt: spent > 0 ? now : input.prevReviewsAt,
    upserted,
    openMrs: openMrs?.map((m) => {
      const at = stamped.get(keyOf(m));
      return at === undefined ? m : { ...m, fetchedAtMs: at };
    }),
  };
}
