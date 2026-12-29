/** A number from outside, rounded down and held within `[min, max]`; `fallback` when it is no finite number. */
export function clampedInt(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.floor(value)))
    : fallback;
}
