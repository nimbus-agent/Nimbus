import type { Cut } from "./supply-chain-types.ts";

/** The first `max` rows as a brief shows them, with how many there were. */
export function cutList<T, U>(all: readonly T[], max: number, show: (row: T) => U): Cut<U> {
  return { rows: all.slice(0, max).map(show), total: all.length };
}

/** The line that says how many rows a list left out; none when it shows them all. */
export function moreLine(list: Cut<unknown>): string[] {
  const left = list.total - list.rows.length;
  return left > 0 ? [`- and ${String(left)} more`] : [];
}
