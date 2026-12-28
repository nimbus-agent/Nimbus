/** Reading a briefing row's metadata without trusting its shape. */

export type Meta = Record<string, unknown>;

export function numOf(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function strOf(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}
