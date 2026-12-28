// Reading one object out of a reply without reaching its prototype.

/** `v[key]` when it is an own property holding a plain (non-array) object. */
export function ownRecord(v: unknown, key: string): Record<string, unknown> | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v) || !Object.hasOwn(v, key)) {
    return undefined;
  }
  const inner: unknown = (v as Record<string, unknown>)[key];
  return typeof inner === "object" && inner !== null && !Array.isArray(inner)
    ? (inner as Record<string, unknown>)
    : undefined;
}
