import { RateLimitError, type SyncContext, UnauthenticatedError } from "../../../sync/types.ts";
import { asRecord, numberField, stringField } from "../../unknown-record.ts";
import {
  fetchPagesSameOrigin,
  fetchReviewJson,
  fetchReviewPage,
  type PageResult,
  REVIEW_PASS_LIMITS,
  type ReviewBudget,
  type ReviewPageSpec,
  ReviewPassDeadlineError,
  reconcileChildren,
  reviewPassOrder,
  runReviewPass,
  runRotatingPass,
} from "../review-pass.ts";
import { snapshotDue } from "../work-snapshot-run.ts";
import {
  BITBUCKET_OPEN_PR_LIMIT,
  type BitbucketOpenPr,
  type BitbucketReviewCursor,
} from "./cursor.ts";
import { upsertFromPullRequest } from "./pr-upsert.ts";
import {
  type BitbucketPr,
  bitbucketPrItemId,
  upsertComment,
  upsertReviewerState,
} from "./reviews.ts";

/**
 * The Bitbucket review pass (Phase 8.5 slice 3, "Reviews you receive"): the reviewers' verdicts and the
 * line and conversation comments on the owner's open pull requests, each written under its pull request.
 *
 * - **The open set** is listed by the pass itself, once per workspace
 *   (`GET /workspaces/{ws}/pullrequests/{owner uuid}?state=OPEN&sort=-updated_on`), the owner's `uuid`
 *   coming from `GET /user` and cached in the cursor. The newest 20 across all workspaces are upserted as
 *   `pr` rows first (keeping a stored branch), then kept in the cursor with each one's `fetchedAtMs` for
 *   rotation.
 * - **Cadence:** once per snapshot interval, on the cursor's own `reviewsAt`.
 * - **Budget:** `tryAcquire` only, through the shared budget; every request a `GET` with
 *   `redirect: "manual"`, `next` links followed only on the API's own origin. A 429 goes through the shared
 *   fetcher (limiter penalty and `RateLimitError`), not the main sync's plain-`Error` path. A whole-pass
 *   deadline bounds it too. Any error ends the pass, never the sync tick.
 * - **Rotation:** `runRotatingPass` stamps each visited pull request's `fetchedAtMs` unless a budget stop
 *   cut it short, so a page-capped one rotates instead of starving the rest.
 * - **Reconciliation:** only for a pull request whose detail and comments all completed untruncated.
 */

const SERVICE_ID = "bitbucket";
export const BITBUCKET_API_ROOT = "https://api.bitbucket.org/2.0";
const PAGE_SIZE = 100;
const CHILD_TYPES = ["reviewer_state", "review_comment"] as const;

type Listed = { readonly rec: Record<string, unknown>; readonly open: BitbucketOpenPr };

/** Plain UTF-16 code-unit order, the order a bare `sort()` gives strings. */
const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : Number(a > b));

const nextOfBody = (_res: Response, _current: string, parsed: unknown): string | null => {
  const next = asRecord(parsed)?.["next"];
  return typeof next === "string" && next !== "" ? next : null;
};

const valuesOf = (parsed: unknown): unknown[] | undefined => {
  const values = asRecord(parsed)?.["values"];
  return Array.isArray(values) ? (values as unknown[]) : undefined;
};

/** Page spec for Bitbucket: `{ values, next }` envelopes; errors carry the label and status only. */
function pageSpec(auth: string, signal: AbortSignal): ReviewPageSpec {
  return {
    signal,
    label: "Bitbucket review pass",
    service: SERVICE_ID,
    headers: { Authorization: auth, Accept: "application/json" },
    itemsOf: valuesOf,
    nextUrl: nextOfBody,
  };
}

/** One listed pull request; its repo comes from `destination.repository.full_name`. */
function parseListedPr(raw: Record<string, unknown>): Listed | undefined {
  const id = numberField(raw, "id");
  const repo = stringField(
    asRecord(asRecord(raw["destination"])?.["repository"]) ?? {},
    "full_name",
  );
  if (id === undefined || repo === undefined || !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repo)) {
    return undefined;
  }
  const updated = Date.parse(stringField(raw, "updated_on") ?? "");
  return {
    rec: raw,
    open: { repo, id, updatedAtMs: Number.isFinite(updated) ? updated : 0, fetchedAtMs: null },
  };
}

function newestFirst(listed: Listed[]): Listed[] {
  return listed
    .toSorted(
      (a, b) =>
        b.open.updatedAtMs - a.open.updatedAtMs ||
        a.open.repo.localeCompare(b.open.repo) ||
        a.open.id - b.open.id,
    )
    .slice(0, BITBUCKET_OPEN_PR_LIMIT);
}

/** The owner's account `uuid`: the cached one, else `GET /user` (one token). Null when it cannot be had. */
async function ownerUuid(
  ctx: SyncContext,
  spec: ReviewPageSpec,
  cached: string | undefined,
  budget: ReviewBudget,
): Promise<string | null> {
  if (cached !== undefined) return cached;
  if (!(await budget.take())) return null;
  const got = await fetchReviewJson(ctx, spec, `${BITBUCKET_API_ROOT}/user`);
  const uuid = stringField(asRecord(got?.parsed) ?? {}, "uuid");
  return uuid !== undefined && /^\{?[\w-]{1,64}\}?$/.test(uuid) ? uuid : null;
}

/**
 * Lists one workspace's open pull requests by the owner (one page, one token). Null when the budget is dry;
 * empty when the workspace could not be listed, which skips it. A rate limit, a revoked credential or the pass
 * deadline ends the pass instead.
 */
async function listWorkspace(
  ctx: SyncContext,
  spec: ReviewPageSpec,
  uuid: string,
  ws: string,
  budget: ReviewBudget,
): Promise<Listed[] | null> {
  if (!(await budget.take())) return null;
  const url = `${BITBUCKET_API_ROOT}/workspaces/${encodeURIComponent(ws)}/pullrequests/${encodeURIComponent(uuid)}?state=OPEN&sort=-updated_on&pagelen=${String(BITBUCKET_OPEN_PR_LIMIT)}`;
  try {
    const page = await fetchReviewPage(ctx, spec, url);
    return page.items.map(parseListedPr).filter((l) => l !== undefined);
  } catch (err) {
    const endsPass =
      err instanceof RateLimitError ||
      err instanceof UnauthenticatedError ||
      err instanceof ReviewPassDeadlineError;
    if (endsPass) throw err;
    ctx.logger.warn(
      {
        service: SERVICE_ID,
        reviewPass: "workspace_skipped",
        err: err instanceof Error ? err.message : "unknown",
      },
      "review pass skipped one workspace",
    );
    return [];
  }
}

/** Upserts the newest 20 listed pull requests as `pr` rows; returns them as the open set. */
function upsertNewest(ctx: SyncContext, all: Listed[]): BitbucketOpenPr[] {
  const top = newestFirst(all);
  const now = Date.now();
  ctx.writeBatch(() => {
    for (const { rec, open } of top) upsertFromPullRequest(ctx, open.repo, rec, now);
  });
  return top.map((t) => t.open);
}

/**
 * Lists the owner's open pull requests in each workspace (one page, one token each) and upserts the newest
 * 20 as `pr` rows. When the budget runs dry partway, the workspaces already listed are kept; null only when it
 * ran dry before the first one (the stored open set then stands).
 */
async function listOpenPrs(
  ctx: SyncContext,
  spec: ReviewPageSpec,
  uuid: string,
  workspaces: readonly string[],
  budget: ReviewBudget,
): Promise<BitbucketOpenPr[] | null> {
  const all: Listed[] = [];
  let listedAny = false;
  for (const ws of workspaces) {
    const listed = await listWorkspace(ctx, spec, uuid, ws, budget); // NOSONAR S9382: one budget, spent in order
    if (listed === null) break;
    listedAny = true;
    all.push(...listed);
  }
  if (!listedAny) return null;
  return upsertNewest(ctx, all);
}

const prPath = (pr: BitbucketPr): string => {
  const [ws = "", slug = ""] = pr.repo.split("/");
  return `${BITBUCKET_API_ROOT}/repositories/${encodeURIComponent(ws)}/${encodeURIComponent(slug)}/pullrequests/${String(pr.id)}`;
};

type Fetched = { items: Record<string, unknown>[]; complete: boolean };

/** Fetches and writes one pull request's verdicts and comments; reconciles them when every fetch completed. */
async function passOnePr(
  ctx: SyncContext,
  spec: ReviewPageSpec,
  pr: BitbucketPr,
  budget: ReviewBudget,
): Promise<void> {
  if (!(await budget.take())) return;
  const detail = asRecord((await fetchReviewJson(ctx, spec, prPath(pr)))?.parsed);
  if (detail === undefined) throw new TypeError("Bitbucket review pass: not an object");
  const participants = Array.isArray(detail["participants"])
    ? (detail["participants"] as unknown[])
    : [];
  const comments: Fetched = await fetchPagesSameOrigin(
    `${prPath(pr)}/comments?pagelen=${String(PAGE_SIZE)}`,
    (url): Promise<PageResult<Record<string, unknown>>> => fetchReviewPage(ctx, spec, url),
    budget,
    REVIEW_PASS_LIMITS.pagesPerEndpoint,
  );
  const prUrl = stringField(asRecord(asRecord(detail["links"])?.["html"]) ?? {}, "href");
  const now = Date.now();
  const kept = new Set<string>();
  ctx.writeBatch(() => {
    for (const raw of participants) {
      const p = asRecord(raw);
      const ext = p === undefined ? undefined : upsertReviewerState(ctx, pr, prUrl, p, now);
      if (ext !== undefined) kept.add(ext);
    }
    for (const c of comments.items) {
      const ext = upsertComment(ctx, pr, c, now);
      if (ext !== undefined) kept.add(ext);
    }
    if (comments.complete) reconcileChildren(ctx, bitbucketPrItemId(pr), kept, CHILD_TYPES);
  });
}

export type BitbucketReviewPassInput = {
  /** `Basic ...` header value. */
  readonly auth: string;
  /** The workspaces seen in the synced repo list (deduplicated here). */
  readonly workspaces: readonly string[];
  readonly stored: BitbucketReviewCursor;
  readonly intervalMs: number;
  /** The pass deadline; default `REVIEW_PASS_DEADLINE_MS` (tests shorten it). */
  readonly deadlineMs?: number;
};

const keyOf = (p: { repo: string; id: number }): string => `${p.repo}#${String(p.id)}`;

/**
 * Runs the pass when due, visiting the open set in `reviewPassOrder` (never-fetched and updated first, then
 * the longest-unfetched), so a budget that covers a few pull requests per pass still reaches them all.
 * Returns the cursor's review fields, updated.
 */
export async function runBitbucketReviewPass(
  ctx: SyncContext,
  input: BitbucketReviewPassInput,
): Promise<BitbucketReviewCursor> {
  const now = Date.now();
  const next: BitbucketReviewCursor = { ...input.stored };
  const workspaces = [...new Set(input.workspaces)].sort(compareCodeUnits);
  if (
    workspaces.length === 0 ||
    !snapshotDue(input.stored.reviewsAt ?? null, now, input.intervalMs)
  ) {
    return next;
  }
  const stamped = new Map<string, number>();
  const { spent } = await runReviewPass(SERVICE_ID, ctx, input.deadlineMs, async (run) => {
    // Everything that can throw runs inside the isolation: a limiter or an index read that throws ends the
    // pass, never the tick.
    const spec = pageSpec(input.auth, run.signal);
    const uuid = await ownerUuid(ctx, spec, input.stored.ownerUuid, run.budget);
    if (uuid === null) return;
    next.ownerUuid = uuid;
    const listed = await listOpenPrs(ctx, spec, uuid, workspaces, run.budget);
    if (listed === null) return;
    const fetched = new Map((input.stored.openPrs ?? []).map((p) => [keyOf(p), p.fetchedAtMs]));
    next.openPrs = listed.map((p) => ({ ...p, fetchedAtMs: fetched.get(keyOf(p)) ?? null }));
    await runRotatingPass({
      service: SERVICE_ID,
      logger: ctx.logger,
      run,
      prs: reviewPassOrder(next.openPrs),
      unit: "pr",
      visit: (open) => passOnePr(ctx, spec, { repo: open.repo, id: open.id }, run.budget),
      stamp: (open, at) => stamped.set(keyOf(open), at),
    });
  });
  if (spent > 0) next.reviewsAt = now;
  if (next.openPrs !== undefined) {
    next.openPrs = next.openPrs.map((p) => {
      const at = stamped.get(keyOf(p));
      return at === undefined ? p : { ...p, fetchedAtMs: at };
    });
  }
  return next;
}
