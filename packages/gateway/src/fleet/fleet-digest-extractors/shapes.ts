/** Reading an unknown findings object, and building a summary out of what was read. */

import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import type { BriefSummary } from "../fleet-digest-types.ts";

/** Sorted once, here, so no caller has to remember to (spec § 8.1). */
export function summary(keys: readonly string[], metrics: Record<string, number>): BriefSummary {
  return { keys: [...keys].sort(codeUnitCompare), metrics: Object.freeze({ ...metrics }) };
}

export function rec(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/**
 * Every value read through here is a COUNT — `rootsTotal`, `pending`, `mergedPrs`, and the nine
 * others — so the domain is the non-negative integers, and `Number.isFinite` alone let `-1` and
 * `1.5` through as valid fleet metrics. A count is the one thing a digest compares between runs;
 * an impossible one is an unreadable brief, and this file's doctrine is to report that as not
 * summarizable rather than to publish a number it cannot stand behind.
 *
 * `Number.isInteger` SUBSUMES `Number.isFinite` (`NaN` and both infinities are non-integers), so
 * this is the same three conditions it replaced, not a fourth one bolted on.
 */
function numAt(o: Record<string, unknown>, k: string): number | undefined {
  const v = o[k];
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
}

/**
 * Every listed key must be a finite number, else `undefined`. Narrow BY DESIGN: a full-shape
 * validator for a type that already typechecks elsewhere is a second definition free to drift.
 *
 * GENERIC over the key list so the result is `Record<K, number>` and not
 * `Record<string, number>`. Under this repo's `noUncheckedIndexedAccess` the latter would type
 * every read as `number | undefined` and force a cast at each of the twelve call sites below —
 * casts that would each be a place the guard above silently stops meaning anything.
 */
export function numbers<K extends string>(
  o: Record<string, unknown>,
  keys: readonly K[],
): Record<K, number> | undefined {
  const out = {} as Record<K, number>;
  for (const k of keys) {
    const n = numAt(o, k);
    if (n === undefined) return undefined;
    out[k] = n;
  }
  return out;
}
