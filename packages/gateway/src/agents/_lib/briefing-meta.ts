/** Reading a briefing row's metadata without trusting its shape. */

export type Meta = Record<string, unknown>;

export function parseMeta(json: string | null): Meta | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Meta) : null;
  } catch {
    return null;
  }
}

export function numOf(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function strOf(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}
