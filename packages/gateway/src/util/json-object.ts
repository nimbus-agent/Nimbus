/** An object that is neither `null` nor an array. A `Date`, a `Map` or a class instance counts too. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `v` when {@link isRecord} holds, else `undefined`. */
export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return isRecord(v) ? v : undefined;
}

/**
 * A stored JSON column read as an object. A NULL column, text that does not parse, and a value that
 * is not an object (an array included) all answer `null`.
 */
export function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return isRecord(v) ? v : null;
  } catch {
    return null;
  }
}
