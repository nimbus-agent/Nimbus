import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import type { StandupRow } from "../standup-queries.ts";

/** One pull request the owner reviewed in the window. */
export type ReviewedPr = {
  /** The review items' id without its review part, or the id of an item with another id form. */
  readonly key: string;
  readonly title: string;
  readonly url: string | null;
  /** The newest review. */
  readonly atMs: number;
  readonly reviews: number;
};

/** `<service>:<repo>#<pr>#<reviewId>`; the service is part of an item's id. */
const REVIEW_ID = /^(.+#\d+)#[^#]+$/;
const TITLE_PREFIX = "Review on ";

const withoutFragment = (url: string | null): string | null => url?.replace(/#.*$/, "") ?? null;

/**
 * One entry per pull request, newest review first; `rows` must be newest first too. GitHub stores every reply in a review as a review of
 * its own, so one pull request can have many. A row whose id has another form stays an entry of its own.
 */
export function groupReviews(rows: readonly StandupRow[]): ReviewedPr[] {
  const groups = new Map<string, ReviewedPr>();
  const single: ReviewedPr[] = [];
  for (const { id, title, url, atMs } of rows) {
    const key = REVIEW_ID.exec(id)?.[1];
    if (key === undefined) {
      single.push({ key: id, title, url, atMs, reviews: 1 });
      continue;
    }
    const seen = groups.get(key);
    const address = withoutFragment(url);
    if (seen !== undefined) {
      groups.set(key, { ...seen, url: seen.url ?? address, reviews: seen.reviews + 1 });
      continue;
    }
    const name = title.startsWith(TITLE_PREFIX) ? title.slice(TITLE_PREFIX.length) : title;
    groups.set(key, { key, title: name, url: address, atMs, reviews: 1 });
  }
  return [...groups.values(), ...single].sort(
    (a, b) => b.atMs - a.atMs || codeUnitCompare(a.key, b.key),
  );
}
