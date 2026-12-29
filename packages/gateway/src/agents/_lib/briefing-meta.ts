/** Reading a briefing row's metadata without trusting its shape. */

export type Meta = Record<string, unknown>;

export function strOf(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}
