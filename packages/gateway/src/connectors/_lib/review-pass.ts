import type { Provider, ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import type { SyncCapabilities } from "../../sync/sync-capabilities.ts";
import type { SyncContext } from "../../sync/types.ts";

/**
 * The machinery the forge connectors' review passes share: a request budget over the rate limiter,
 * same-origin paging, error isolation and child reconciliation. The passes themselves (what to fetch,
 * how to map it) live in each connector.
 */

export const REVIEW_PASS_LIMITS = { prs: 20, pagesPerEndpoint: 5, requests: 60 } as const;

export interface ReviewBudget {
  /** Takes one request token; false when the limiter is out of tokens or the pass hit its cap. */
  take(): Promise<boolean>;
  /** Requests taken so far. */
  readonly spent: number;
}

/**
 * `tryAcquire`, never `acquire`: `acquire` would sleep out a penalty window inside one of the few
 * scheduler slots (see `prfiles/pr-file-fetch.ts`). A miss stops the pass; the next interval resumes.
 */
export function createReviewBudget(
  service: Provider,
  rateLimiter: Pick<ProviderRateLimiter, "tryAcquire">,
): ReviewBudget {
  let spent = 0;
  return {
    async take() {
      if (spent >= REVIEW_PASS_LIMITS.requests) return false;
      if (!(await rateLimiter.tryAcquire(service))) return false;
      spent += 1;
      return true;
    },
    get spent() {
      return spent;
    },
  };
}

/** A budget that also remembers it ran dry, so the pass stops at the first miss. */
export function trackingBudget(inner: ReviewBudget): ReviewBudget & { readonly dry: boolean } {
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

export interface PageResult<T> {
  items: readonly T[];
  next: string | null;
}

/**
 * Pages from `firstUrl`, spending one budget token per page. A `next` link is followed only when it
 * shares `firstUrl`'s origin (the caller's `fetchPage` is expected to fetch with `redirect: "manual"`,
 * as `fetchSameOriginOnly` does). `complete` is false when paging stopped on the page cap, a budget
 * stop, or an off-origin or malformed `next` link; the caller must then not reconcile.
 */
export async function fetchPagesSameOrigin<T>(
  firstUrl: string,
  fetchPage: (url: string) => Promise<PageResult<T>>,
  budget: ReviewBudget,
  maxPages: number,
): Promise<{ items: T[]; complete: boolean }> {
  const origin = new URL(firstUrl).origin;
  const items: T[] = [];
  let url: string | null = firstUrl;
  for (let page = 0; page < maxPages; page++) {
    if (url === null) break;
    if (!(await budget.take())) return { items, complete: false }; // NOSONAR S9382: pages are sequential by nature
    const res: PageResult<T> = await fetchPage(url); // NOSONAR S9382: the next URL comes from this response
    items.push(...res.items);
    url = res.next;
    if (url !== null && !sameOrigin(url, origin)) return { items, complete: false };
  }
  return { items, complete: url === null };
}

function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** Runs the pass; any error, `RateLimitError` included, is logged and ends this pass only. */
export async function runReviewPassIsolated(
  service: string,
  logger: SyncContext["logger"],
  fn: () => Promise<void>,
): Promise<void> {
  try {
    await fn();
  } catch (err) {
    logger.warn(
      { service, reviewPass: "failed", err: err instanceof Error ? err.message : "unknown" },
      "review pass ended early; the main sync is unaffected",
    );
  }
}

/**
 * Deletes the parent's children (of `types`) whose external id is not in `keptExternalIds`. Call it
 * only when every fetch for that pull request completed untruncated.
 */
export function reconcileChildren(
  caps: Pick<SyncCapabilities, "listChildItems" | "deleteItemById">,
  parentId: string,
  keptExternalIds: ReadonlySet<string>,
  types: readonly string[],
): void {
  for (const child of caps.listChildItems(parentId, types)) {
    if (!keptExternalIds.has(child.externalId)) caps.deleteItemById(child.id);
  }
}

/** What {@link reviewPassOrder} needs of an open pull request. */
export interface ReviewPassCandidate {
  /** The forge's last-updated time of the pull request. */
  readonly updatedAtMs: number;
  /** When every fetch for it last completed untruncated; null when that never happened. */
  readonly fetchedAtMs: number | null;
}

/**
 * The order a pass visits the open set in, so a budget that covers only a few pull requests per pass still
 * reaches every one of them over successive passes:
 *
 * 1. pull requests never fully fetched, or updated since they were (`updatedAtMs > fetchedAtMs`), newest first;
 * 2. then every other one, the longest since its last full fetch first.
 *
 * Unchanged pull requests are not skipped: on GitLab and Bitbucket a verdict need not bump the pull request's
 * updated time, so each must still come round. Ties keep the input order.
 */
export function reviewPassOrder<T extends ReviewPassCandidate>(prs: readonly T[]): T[] {
  const stale = (p: T): boolean => p.fetchedAtMs === null || p.updatedAtMs > p.fetchedAtMs;
  const first = prs.filter(stale).sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const rest = prs
    .filter((p) => !stale(p))
    .sort((a, b) => (a.fetchedAtMs ?? 0) - (b.fetchedAtMs ?? 0));
  return [...first, ...rest];
}
