/**
 * Deterministic, locale-independent code-unit comparison for canonical key/array ordering.
 *
 * Must NOT use `localeCompare` (locale-dependent → would break the cross-machine stability of any
 * signed canonical form). Matches the default `Array.prototype.sort()` lexicographic order.
 *
 * Shared by the hashes, the signed forms and the listings whose order must be the same on every
 * machine, so the comparison lives in exactly one place.
 */
export function codeUnitCompare(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}
