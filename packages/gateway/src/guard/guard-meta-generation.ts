/**
 * A counter every in-process `guard_meta` writer bumps (`setMeta` in the rebuild, `markGuardStale`), so a
 * cached freshness decision (`guard-freshness.ts`) is dropped the moment the meta it was read from changes.
 * A leaf: both writers and the cache import it without a cycle.
 */
let generation = 0;

export function noteGuardMetaWrite(): void {
  generation++;
}

export function guardMetaGeneration(): number {
  return generation;
}
