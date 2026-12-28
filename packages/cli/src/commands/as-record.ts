/** An `unknown` IPC response as a keyed record; anything that is not an object reads as empty. */
export function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/** An `unknown` value as a keyed record, or `undefined` when it is not an object. */
export function asOptionalRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}
