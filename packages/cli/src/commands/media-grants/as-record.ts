/** Narrowing of an unknown IPC value, for the media grant modules. */

// ---------------------------------------------------------------------------------------------
// Gateway-facing orchestration below. Only the pure functions above are unit-tested directly;
// this glue is exercised end to end by hand and through the gateway's own IPC tests
// (`media-rpc.test.ts` / `dispatchers.test.ts`), which pin the wire shapes this file consumes.
// ---------------------------------------------------------------------------------------------

/** Narrows an `unknown` IPC response to a keyed record, matching the gateway's own `asRecord`. */
export function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}
