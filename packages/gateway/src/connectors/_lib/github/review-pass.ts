import { itemPrimaryKey } from "../../../index/item-key.ts";
import { RateLimitError, type SyncContext, UnauthenticatedError } from "../../../sync/types.ts";
import { repoFullFromRepositoryUrl } from "../../github-issue-meta.ts";
import {
  buildGithubEventHeaders,
  throwGithubRateLimitErrorIfApplicable,
} from "../../github-rest-support.ts";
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
} from "../review-pass.ts";
import { snapshotDue } from "../work-snapshot-run.ts";
import { githubPrExternalId, githubReviewExternalId } from "./ids.ts";
import { type GithubCommentKind, upsertReview, upsertReviewComment } from "./reviews.ts";

/**
 * The GitHub review pass (Phase 8.5 slice 3, "Reviews you receive"): the reviews, line comments and
 * conversation comments on the owner's open pull requests, each written under its pull request.
 *
 * - **The open set** is the `authored_open` snapshot search's pull-request hits. `github-sync.ts` hands
 *   them over when that search completed this tick, and keeps the newest {@link REVIEW_PASS_LIMITS}`.prs`
 *   of them in its cursor, so the pass can run on its own cadence when the snapshot did not (it was not
 *   due, or a rate limit stopped it before `authored_open`).
 * - **Cadence:** once per snapshot interval, on the cursor's own `reviewsAt`. A tick on which the pass
 *   could not take its first token does not count as an attempt, so a rate limit in the snapshot searches
 *   does not skip it for a full interval.
 * - **Budget:** `tryAcquire` only, through the shared budget; every page a `GET` with `redirect: "manual"`,
 *   `next` links followed only on the API's own origin. Any error ends the pass, never the sync tick.
 * - **Reconciliation:** only for a pull request whose three fetches all completed untruncated.
 */

const SERVICE_ID = "github";
const PAGE_SIZE = 100;
/** One request's deadline (headers and body), so a stalled API cannot hold a scheduler slot. */
const REQUEST_TIMEOUT_MS = 15_000;
const CHILD_TYPES = ["review", "review_comment"] as const;

export type GithubOpenPr = {
  readonly repo: string;
  readonly number: number;
  readonly updatedAtMs: number;
  /** When all three fetches for it last completed untruncated (`reviewPassOrder`); null = never. */
  readonly fetchedAtMs: number | null;
};

function newestFirst(prs: GithubOpenPr[]): GithubOpenPr[] {
  return prs
    .sort(
      (a, b) =>
        b.updatedAtMs - a.updatedAtMs || a.repo.localeCompare(b.repo) || a.number - b.number,
    )
    .slice(0, REVIEW_PASS_LIMITS.prs);
}

/** The pull-request hits of an `authored_open` search page, newest `updated_at` first, capped. */
export function githubOpenPrsFromHits(items: readonly unknown[]): GithubOpenPr[] {
  const out: GithubOpenPr[] = [];
  for (const raw of items) {
    const hit = asRecord(raw);
    if (hit === undefined || hit["pull_request"] === undefined) continue;
    const repoUrl = stringField(hit, "repository_url");
    const repo = repoUrl === undefined ? undefined : repoFullFromRepositoryUrl(repoUrl);
    const number = numberField(hit, "number");
    if (repo === undefined || number === undefined) continue;
    const updated = Date.parse(stringField(hit, "updated_at") ?? "");
    out.push({
      repo,
      number,
      updatedAtMs: Number.isFinite(updated) ? updated : 0,
      fetchedAtMs: null,
    });
  }
  return newestFirst(out);
}

/** The cursor form: `[repo, number, updatedAtMs, fetchedAtMs]` tuples. */
export function encodeGithubOpenPrs(
  prs: readonly GithubOpenPr[],
): Array<[string, number, number, number | null]> {
  return prs.map((p) => [p.repo, p.number, p.updatedAtMs, p.fetchedAtMs]);
}

/** The cursor's open set, or null when it has none (never captured, or unreadable). */
export function decodeGithubOpenPrs(raw: unknown): GithubOpenPr[] | null {
  if (!Array.isArray(raw)) return null;
  const out: GithubOpenPr[] = [];
  for (const t of raw) {
    if (!Array.isArray(t)) continue;
    const [repo, number, updatedAtMs, fetchedRaw] = t as unknown[];
    if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) continue;
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) continue;
    if (typeof updatedAtMs !== "number" || !Number.isFinite(updatedAtMs)) continue;
    // Absent (a cursor written before this field), null, or not a finite time: never fetched.
    const fetchedAtMs =
      typeof fetchedRaw === "number" && Number.isFinite(fetchedRaw) ? fetchedRaw : null;
    out.push({ repo, number, updatedAtMs, fetchedAtMs });
  }
  return newestFirst(out);
}

/** One page of a GitHub list endpoint. Errors carry the endpoint label and status, never a URL or header. */
async function fetchGithubPage(
  ctx: SyncContext,
  pat: string,
  url: string,
): Promise<PageResult<Record<string, unknown>>> {
  const res = await fetchSameOriginOnly(url, {
    method: "GET",
    headers: buildGithubEventHeaders(pat, null),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (res.status === 401) throw new UnauthenticatedError("GitHub review pass: unauthorized (401)");
  throwGithubRateLimitErrorIfApplicable(ctx, res, "review pass");
  const text = await res.text();
  if (!res.ok) throw new Error(`GitHub review pass: HTTP ${String(res.status)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new TypeError("GitHub review pass: invalid JSON");
  }
  if (!Array.isArray(parsed)) throw new TypeError("GitHub review pass: not a list");
  const items: Record<string, unknown>[] = [];
  for (const raw of parsed) {
    const rec = asRecord(raw);
    if (rec !== undefined) items.push(rec);
  }
  return { items, next: nextPageUrl(res.headers.get("link")) };
}

/** A budget that also remembers it ran dry, so the pass stops at the first miss. */
function trackingBudget(inner: ReviewBudget): ReviewBudget & { readonly dry: boolean } {
  let dry = false;
  return {
    async take() {
      const ok = await inner.take();
      if (!ok) dry = true;
      return ok;
    },
    get spent() {
      return inner.spent;
    },
    get dry() {
      return dry;
    },
  };
}

type Fetched = { items: Record<string, unknown>[]; complete: boolean };

/**
 * Fetches and writes one pull request's reviews and comments; reconciles them when all three completed.
 * Returns whether they all did (the caller then stamps the pull request's `fetchedAtMs`).
 */
async function passOnePr(
  ctx: SyncContext,
  pat: string,
  restRoot: string,
  pr: GithubOpenPr,
  budget: ReviewBudget,
): Promise<boolean> {
  const parentId = itemPrimaryKey(SERVICE_ID, githubPrExternalId(pr.repo, pr.number));
  const n = String(pr.number);
  const q = `?per_page=${String(PAGE_SIZE)}`;
  const pages = (path: string): Promise<Fetched> =>
    fetchPagesSameOrigin(
      `${restRoot}/repos/${pr.repo}/${path}${q}`,
      (url) => fetchGithubPage(ctx, pat, url),
      budget,
      REVIEW_PASS_LIMITS.pagesPerEndpoint,
    );
  const reviews = await pages(`pulls/${n}/reviews`);
  const inline = await pages(`pulls/${n}/comments`);
  const convo = await pages(`issues/${n}/comments`);
  const now = Date.now();
  const kept = new Set<string>();
  const complete = reviews.complete && inline.complete && convo.complete;
  ctx.writeBatch(() => {
    for (const r of reviews.items) {
      const id = numberField(r, "id");
      if (id !== undefined && upsertReview(ctx, pr.repo, r, pr.number, now)) {
        kept.add(githubReviewExternalId(pr.repo, pr.number, id));
      }
    }
    const comments: Array<[Fetched, GithubCommentKind]> = [
      [inline, "inline"],
      [convo, "conversation"],
    ];
    for (const [fetched, kind] of comments) {
      for (const c of fetched.items) {
        const ext = upsertReviewComment(ctx, pr.repo, pr.number, c, kind, now);
        if (ext !== undefined) kept.add(ext);
      }
    }
    if (complete) reconcileChildren(ctx, parentId, kept, CHILD_TYPES);
  });
  return complete;
}

export type GithubReviewPassInput = {
  readonly pat: string;
  readonly restRoot: string;
  /** This tick's `authored_open` hits, when that search completed (their `fetchedAtMs` is not known). */
  readonly freshOpenPrs: readonly GithubOpenPr[] | undefined;
  /** The cursor's open set, with each pull request's `fetchedAtMs`; null when never captured. */
  readonly storedOpenPrs: readonly GithubOpenPr[] | null;
  readonly prevReviewsAt: number | null;
  readonly intervalMs: number;
};

export type GithubReviewPassResult = {
  /** The cursor's next `reviewsAt`: unchanged when the pass did not start. */
  readonly reviewsAt: number | null;
  /** The cursor's next open set, each pull request's `fetchedAtMs` carried or freshly stamped. */
  readonly openPrs: GithubOpenPr[] | null;
};

/** The fresh hits with each one's `fetchedAtMs` carried from the cursor; the cursor's set when none. */
function currentOpenSet(input: GithubReviewPassInput): GithubOpenPr[] | null {
  if (input.freshOpenPrs === undefined) return input.storedOpenPrs?.slice() ?? null;
  const fetched = new Map(
    (input.storedOpenPrs ?? []).map((p) => [`${p.repo}#${String(p.number)}`, p.fetchedAtMs]),
  );
  return input.freshOpenPrs.map((p) => ({
    ...p,
    fetchedAtMs: fetched.get(`${p.repo}#${String(p.number)}`) ?? null,
  }));
}

/**
 * Runs the pass when due, visiting the open set in `reviewPassOrder` (never-fetched and updated first, then
 * the longest-unfetched), so a budget that covers a few pull requests per pass still reaches them all.
 */
export async function runGithubReviewPass(
  ctx: SyncContext,
  input: GithubReviewPassInput,
): Promise<GithubReviewPassResult> {
  const now = Date.now();
  const openPrs = currentOpenSet(input);
  if (openPrs === null || !snapshotDue(input.prevReviewsAt, now, input.intervalMs)) {
    return { reviewsAt: input.prevReviewsAt, openPrs };
  }
  const stamped = new Map<GithubOpenPr, number>();
  let started = false;
  await runReviewPassIsolated(SERVICE_ID, ctx.logger, async () => {
    // Inside the isolation too: an index read or a limiter that throws ends the pass, never the tick.
    const prs = reviewPassOrder(openPrs).filter((p) =>
      ctx.itemExists(itemPrimaryKey(SERVICE_ID, githubPrExternalId(p.repo, p.number))),
    );
    const budget = trackingBudget(createReviewBudget(SERVICE_ID, ctx.rateLimiter));
    if (prs.length === 0) started = true;
    for (const pr of prs) {
      try {
        const complete = await passOnePr(ctx, input.pat, input.restRoot, pr, budget); // NOSONAR S9382: one budget, spent in order
        if (complete) stamped.set(pr, Date.now());
      } catch (err) {
        // A rate limit or a revoked token ends the pass; any other failure skips this pull request
        // (it is not reconciled) so one bad repository cannot starve the rest.
        if (err instanceof RateLimitError || err instanceof UnauthenticatedError) throw err;
        ctx.logger.warn(
          {
            service: SERVICE_ID,
            reviewPass: "pr_skipped",
            err: err instanceof Error ? err.message : "unknown",
          },
          "review pass skipped one pull request",
        );
      } finally {
        if (budget.spent > 0) started = true;
      }
      if (budget.dry) break;
    }
  });
  return {
    reviewsAt: started ? now : input.prevReviewsAt,
    openPrs: openPrs.map((p) => {
      const at = stamped.get(p);
      return at === undefined ? p : { ...p, fetchedAtMs: at };
    }),
  };
}
