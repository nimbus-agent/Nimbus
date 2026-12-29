/** An object that is neither `null` nor an array: what a reply must be before a field of it is read. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** The texts of a list; members of another kind are left out. */
export function stringsIn(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}
