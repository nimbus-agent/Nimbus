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
    out.push({ repo, number, updatedAtMs: Number.isFinite(updated) ? updated : 0 });
  }
  return newestFirst(out);
}

/** The cursor form: `[repo, number, updatedAtMs]` tuples. */
export function encodeGithubOpenPrs(prs: readonly GithubOpenPr[]): Array<[string, number, number]> {
  return prs.map((p) => [p.repo, p.number, p.updatedAtMs]);
}

/** The cursor's open set, or null when it has none (never captured, or unreadable). */
export function decodeGithubOpenPrs(raw: unknown): GithubOpenPr[] | null {
  if (!Array.isArray(raw)) return null;
  const out: GithubOpenPr[] = [];
  for (const t of raw) {
    if (!Array.isArray(t)) continue;
    const [repo, number, updatedAtMs] = t as unknown[];
    if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) continue;
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) continue;
    if (typeof updatedAtMs !== "number" || !Number.isFinite(updatedAtMs)) continue;
    out.push({ repo, number, updatedAtMs });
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

/** Fetches and writes one pull request's reviews and comments; reconciles them when all three completed. */
async function passOnePr(
  ctx: SyncContext,
  pat: string,
  restRoot: string,
  pr: GithubOpenPr,
  budget: ReviewBudget,
): Promise<void> {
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
    if (reviews.complete && inline.complete && convo.complete) {
      reconcileChildren(ctx, parentId, kept, CHILD_TYPES);
    }
  });
}

export type GithubReviewPassInput = {
  readonly pat: string;
  readonly restRoot: string;
  /** The open set: this tick's `authored_open` hits, else the cursor's; null when never captured. */
  readonly openPrs: readonly GithubOpenPr[] | null;
  readonly prevReviewsAt: number | null;
  readonly intervalMs: number;
};

/** Runs the pass when due; returns the cursor's next `reviewsAt` (unchanged when the pass did not start). */
export async function runGithubReviewPass(
  ctx: SyncContext,
  input: GithubReviewPassInput,
): Promise<number | null> {
  const now = Date.now();
  if (input.openPrs === null || !snapshotDue(input.prevReviewsAt, now, input.intervalMs)) {
    return input.prevReviewsAt;
  }
  const prs = input.openPrs
    .slice(0, REVIEW_PASS_LIMITS.prs)
    .filter((p) =>
      ctx.itemExists(itemPrimaryKey(SERVICE_ID, githubPrExternalId(p.repo, p.number))),
    );
  const budget = trackingBudget(createReviewBudget(SERVICE_ID, ctx.rateLimiter));
  await runReviewPassIsolated(SERVICE_ID, ctx.logger, async () => {
    for (const pr of prs) {
      try {
        await passOnePr(ctx, input.pat, input.restRoot, pr, budget); // NOSONAR S9382: one budget, spent in order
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
      }
      if (budget.dry) break;
    }
  });
  return prs.length > 0 && budget.spent === 0 ? input.prevReviewsAt : now;
}
