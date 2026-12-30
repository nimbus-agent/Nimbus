/** Values out of JSON that nobody has checked yet. */

export function positiveIntegerOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}
