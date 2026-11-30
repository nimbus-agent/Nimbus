import { codeUnitCompare } from "../util/code-unit-compare.ts";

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
  const updatedAtMs =
    reading === null ? before : before === null ? reading : Math.max(before, reading);
  map.set(key, { updatedAtMs, environments });
}
