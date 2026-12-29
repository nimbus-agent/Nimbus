/** How many characters `v` has as JSON; `Infinity` when it cannot be encoded, so that a limit always refuses it. */
export function jsonLength(v: unknown): number {
  try {
    return (JSON.stringify(v) ?? "").length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}
