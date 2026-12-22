/**
 * A stored JSON column read as an object. A NULL column, text that does not parse, and a value that
 * is not an object (an array included) all answer `null`.
 */
export function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
