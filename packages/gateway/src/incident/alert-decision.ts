import { CONCURRENT_WINDOW_MS, codeUnitCompare } from "./lanes/caps.ts";

/**
 * What happens to one critical alert of a monitoring tool: it joins the record of a page about the same outage,
 * joins an earlier alert that has a record, opens its own, or waits a little for a page. Pure: the caller
 * (`alert-decider.ts`) reads the index and stores the answer.
 *
 * Two times by two clocks meet here. When something began is the tool's own time; when the pages were read is
 * this computer's. A computer that is 10 minutes ahead therefore does not wait.
 */

/** A page or an alert that began this close to the alert, before or after, is about the same outage. */
export const OUTAGE_WINDOW_MS = CONCURRENT_WINDOW_MS;
/** How long after an alert a page may still come. */
export const PAGE_WAIT_MS = 10 * 60_000;
/** The longest wait, when a paging tool cannot be read. */
export const PAGE_WAIT_LIMIT_MS = 30 * 60_000;

type Began = { readonly itemId: string; readonly openedAtMs: number };

/** A page of the alert's service. `qualifies`: it gets a record by itself. */
export type NearPage = Began & { readonly qualifies: boolean };

export type AlertQuestion = {
  readonly openedAtMs: number;
  readonly closedAtMs: number | null;
  /** It was over, or older than a day, when the tool was read for the first time. */
  readonly baseline: boolean;
  /** It had stopped and fires again: what was over is not over any more. */
  readonly firesAgain: boolean;
  readonly firstSeenMs: number;
  /** Since when the gateway has been running without a long gap: the pages of a night arrive after it. */
  readonly awakeSinceMs: number;
  readonly nowMs: number;
  /** Since when alerts are decided on. */
  readonly sinceMs: number;
  readonly pages: readonly NearPage[];
  /** Alerts of the same service that have a record of their own. */
  readonly ownAlerts: readonly Began[];
  /** For each connected paging tool the service is linked to: up to when its pages are known. */
  readonly pagesReadMs: readonly (number | null)[];
};

export type AlertAnswer =
  | { readonly state: "joined"; readonly recordItemId: string }
  | { readonly state: "own" | "waiting" | "skipped" };

/** The nearest first; of two equally near ones the earlier. */
function nearest(items: readonly Began[], atMs: number): Began | undefined {
  const distance = (x: Began): number => Math.abs(x.openedAtMs - atMs);
  return [...items].sort(
    (a, b) =>
      distance(a) - distance(b) ||
      a.openedAtMs - b.openedAtMs ||
      codeUnitCompare(a.itemId, b.itemId),
  )[0];
}

/** Whether less than `limitMs` passed since `fromMs`. A time still to come is from a clock that was ahead. */
const within = (fromMs: number, nowMs: number, limitMs: number): boolean =>
  fromMs <= nowMs && nowMs - fromMs < limitMs;

/** Whether a page may still come: a tool was not read late enough, and the wait is not over. */
function pageMayCome(q: AlertQuestion): boolean {
  const knownUntil = q.openedAtMs + PAGE_WAIT_MS;
  if (q.pagesReadMs.every((read) => read !== null && read >= knownUntil)) return false;
  return (
    within(q.firstSeenMs, q.nowMs, PAGE_WAIT_LIMIT_MS) ||
    within(q.awakeSinceMs, q.nowMs, PAGE_WAIT_MS)
  );
}

export function decideAlert(q: AlertQuestion): AlertAnswer {
  const firesAgain = q.firesAgain && q.closedAtMs === null;
  if ((q.baseline && !firesAgain) || (q.closedAtMs !== null && q.closedAtMs < q.sinceMs)) {
    return { state: "skipped" };
  }
  const near = <T extends Began>(items: readonly T[]): T[] =>
    items.filter((x) => Math.abs(x.openedAtMs - q.openedAtMs) <= OUTAGE_WINDOW_MS);
  const pages = near(q.pages);
  const record =
    nearest(
      pages.filter((p) => p.qualifies),
      q.openedAtMs,
    ) ?? nearest(near(q.ownAlerts), q.openedAtMs);
  if (record !== undefined) return { state: "joined", recordItemId: record.itemId };
  // The page about this outage is here and gets no record: nothing is left to wait for.
  if (pages.length > 0 || !pageMayCome(q)) return { state: "own" };
  return { state: "waiting" };
}
