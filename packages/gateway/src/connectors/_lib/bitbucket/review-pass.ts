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
  BITBUCKET_WORKSPACES_PER_PASS,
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
 * - **The open set** is listed by the pass itself, one page per workspace
 *   (`GET /workspaces/{ws}/pullrequests/{owner uuid}?state=OPEN&sort=-updated_on`), the owner's `uuid`
 *   coming from `GET /user` and cached in the cursor. Discovery is resumable: a pass lists at most
 *   `BITBUCKET_WORKSPACES_PER_PASS` workspaces, round-robin from the cursor's `workspaceOffset`, so listing
 *   never spends the limiter's whole burst (5) and the pull requests still get tokens. Each listed workspace's
 *   entries replace its stored ones (carrying `fetchedAtMs`), the other workspaces' stay, and the newest 20 of
 *   the merged set are kept in the cursor for rotation; the listed ones among them are upserted as `pr` rows
 *   first (keeping a stored branch). A listing that fails changes nothing for its workspace and the offset moves
 *   on; only a budget stop (a dry budget or the deadline) holds it, as a rate limit or a revoked credential end
 *   the pass. A new pull request in the k-th workspace from the offset is therefore
 *   discovered within about ⌈k/2⌉ intervals.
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

function newestFirst(prs: readonly BitbucketOpenPr[]): BitbucketOpenPr[] {
  return prs
    .toSorted(
      (a, b) => b.updatedAtMs - a.updatedAtMs || a.repo.localeCompare(b.repo) || a.id - b.id,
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
 * `"failed"` when the workspace could not be listed, which skips it for this pass. A rate limit, a revoked
 * credential or the pass deadline ends the pass instead.
 */
async function listWorkspace(
  ctx: SyncContext,
  spec: ReviewPageSpec,
  uuid: string,
  ws: string,
  budget: ReviewBudget,
): Promise<Listed[] | "failed" | null> {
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
    return "failed";
  }
}

const keyOf = (p: { repo: string; id: number }): string => `${p.repo}#${String(p.id)}`;
const workspaceOf = (repo: string): string => repo.split("/")[0] ?? "";

/**
 * Merges one workspace's listing into the open set: its stored entries (and any stored entry the listing
 * names) are replaced by the listed ones, each keeping its stored `fetchedAtMs`; every other entry stays.
 * Returns the newest 20 of the result.
 */
function mergeWorkspace(
  stored: readonly BitbucketOpenPr[],
  ws: string,
  listed: readonly Listed[],
): BitbucketOpenPr[] {
  const fetched = new Map(stored.map((p) => [keyOf(p), p.fetchedAtMs]));
  const listedKeys = new Set(listed.map((l) => keyOf(l.open)));
  const kept = stored.filter((p) => workspaceOf(p.repo) !== ws && !listedKeys.has(keyOf(p)));
  const fresh = listed.map((l) => ({ ...l.open, fetchedAtMs: fetched.get(keyOf(l.open)) ?? null }));
  return newestFirst([...kept, ...fresh]);
}

/** Upserts the listed pull requests that made the open set as `pr` rows (keeping a stored branch). */
function upsertKept(
  ctx: SyncContext,
  listed: readonly Listed[],
  open: readonly BitbucketOpenPr[],
): void {
  const inSet = new Set(open.map(keyOf));
  const now = Date.now();
  ctx.writeBatch(() => {
    for (const { rec, open: o } of listed) {
      if (inSet.has(keyOf(o))) upsertFromPullRequest(ctx, o.repo, rec, now);
    }
  });
}

/**
 * Lists up to `BITBUCKET_WORKSPACES_PER_PASS` workspaces, round-robin from `next.workspaceOffset`, merging each
 * into `next.openPrs` as it lands (so a later pass-ending error keeps what was already merged). The offset moves
 * past a workspace once it was listed, or failed with an ordinary error (its stored entries then stand, and a
 * workspace that always fails cannot stall the ones after it). Only a budget stop holds it: a dry budget returns
 * here, and the deadline, a rate limit or a revoked credential throw out of the pass.
 */
async function discoverOpenPrs(
  ctx: SyncContext,
  spec: ReviewPageSpec,
  uuid: string,
  workspaces: readonly string[],
  next: BitbucketReviewCursor,
  budget: ReviewBudget,
): Promise<void> {
  const n = workspaces.length;
  const start = (next.workspaceOffset ?? 0) % n;
  for (let i = 0; i < Math.min(BITBUCKET_WORKSPACES_PER_PASS, n); i++) {
    const ws = workspaces[(start + i) % n] ?? "";
    const listed = await listWorkspace(ctx, spec, uuid, ws, budget); // NOSONAR S9382: one budget, spent in order
    if (listed === null) return;
    if (listed !== "failed") {
      next.openPrs = mergeWorkspace(next.openPrs ?? [], ws, listed);
      upsertKept(ctx, listed, next.openPrs);
    }
    next.workspaceOffset = (start + i + 1) % n;
  }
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
    !snapshotDue(input.stored.reviewsAt ?? null, now, input.intervalMs, ctx.forced)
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
    await discoverOpenPrs(ctx, spec, uuid, workspaces, next, run.budget);
    // The visits spend what discovery left on the open set, the stored one when nothing was listed.
    await runRotatingPass({
      service: SERVICE_ID,
      logger: ctx.logger,
      run,
      prs: reviewPassOrder(next.openPrs ?? []),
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
