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
