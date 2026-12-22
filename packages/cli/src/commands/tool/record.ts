/** Narrowing of an unknown IPC value, for the `nimbus tool` modules. */

/** Narrows an `unknown` IPC response to a keyed record. */
export function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}
