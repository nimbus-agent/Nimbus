/** Readers for a field of an object that nobody has checked: a tool's arguments, a reply, a manifest. */
type Fields = Readonly<Record<string, unknown>>;

export function optString(o: Fields, key: string): string | undefined {
  const v = o[key];
  return typeof v === "string" ? v : undefined;
}

export function optNumber(o: Fields, key: string): number | undefined {
  const v = o[key];
  return typeof v === "number" ? v : undefined;
}

export function optBoolean(o: Fields, key: string): boolean | undefined {
  const v = o[key];
  return typeof v === "boolean" ? v : undefined;
}

/** The text at `key`, or "": whoever checks the value then names the real problem. */
export function stringOrEmpty(o: Fields, key: string): string {
  return optString(o, key) ?? "";
}

/** A count out of a reply; 0 when there is none to read. */
export function finiteOrZero(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
