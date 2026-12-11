import { codeUnitCompare } from "../util/code-unit-compare.ts";
import type { FetchOutcome } from "./_lib/fetch-outcome.ts";

/**
 * A flag's latest recorded change across the environments a sync read, and the environments it
 * was seen in. `updatedAtMs` is the source's own last-change time (epoch ms), or `null` when no
 * environment gave one; it is never a creation, last-use or sync time.
 */
export interface FlagChange {
  readonly updatedAtMs: number | null;
  readonly environments: readonly string[];
}

/**
 * Adds one environment's reading of a flag: the environment joins the sorted, de-duplicated list,
 * and the larger finite `atMs` wins (a `null` or non-finite reading never lowers or replaces one).
 */
export function recordFlagChange<K>(
  map: Map<K, FlagChange>,
  key: K,
  environment: string,
  atMs: number | null,
): void {
  const prev = map.get(key);
  const envs = prev?.environments ?? [];
  const environments = envs.includes(environment)
    ? envs
    : [...envs, environment].sort(codeUnitCompare);
  const reading = atMs !== null && Number.isFinite(atMs) ? atMs : null;
  const before = prev?.updatedAtMs ?? null;
  const updatedAtMs = latestOf(before, reading);
  map.set(key, { updatedAtMs, environments });
}

/** The later of two optional change times; null only when both are. */
function latestOf(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/**
 * One optional change-time read: a rejected request (network failure, unreadable body) becomes a
 * failed outcome, so it never stops flag indexing. The error is not logged: its message can carry
 * the request URL, and a Flagsmith URL carries the environment key.
 */
export async function optionalRead(read: () => Promise<FetchOutcome>): Promise<FetchOutcome> {
  try {
    return await read();
  } catch {
    return { kind: "http_error", bytes: 0, status: 0 };
  }
}
