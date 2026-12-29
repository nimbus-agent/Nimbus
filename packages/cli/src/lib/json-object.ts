/** An object that is neither `null` nor an array. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** An `unknown` IPC response as a keyed record; anything that is not an object reads as empty. */
export function asRecord(v: unknown): Record<string, unknown> {
  return isRecord(v) ? v : {};
}

/** An `unknown` value as a keyed record, or `undefined` when it is not an object. */
export function asOptionalRecord(v: unknown): Record<string, unknown> | undefined {
  return isRecord(v) ? v : undefined;
}

/** `v` as a keyed record; anything else is refused as `malformed <what>`. */
export function requireRecord(v: unknown, what: string): Record<string, unknown> {
  if (!isRecord(v)) throw new Error(`malformed ${what}`);
  return v;
}
