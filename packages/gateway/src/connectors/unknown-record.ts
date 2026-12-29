import { asRecord } from "../util/json-object.ts";

export { asRecord };

export function stringField(r: Record<string, unknown>, key: string): string | undefined {
  const v = r[key];
  return typeof v === "string" ? v : undefined;
}

export function numberField(r: Record<string, unknown>, key: string): number | undefined {
  const v = r[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** `parsed[key]` as an array; empty when `parsed` is not an object or the field is not an array. */
export function extractArray(parsed: unknown, key: string): unknown[] {
  const v = asRecord(parsed)?.[key];
  return Array.isArray(v) ? v : [];
}

/** The object entries of `parsed[key]`. */
export function extractRecords(parsed: unknown, key: string): Record<string, unknown>[] {
  return extractArray(parsed, key).flatMap<Record<string, unknown>>(
    (entry) => asRecord(entry) ?? [],
  );
}

/** A string field with something in it: an empty string counts as absent. */
export function nonEmptyStringField(r: Record<string, unknown>, key: string): string | undefined {
  const v = stringField(r, key);
  return v === "" ? undefined : v;
}

/** {@link nonEmptyStringField} for a column that stores `null`. */
export function nonEmptyStringOrNull(r: Record<string, unknown>, key: string): string | null {
  return nonEmptyStringField(r, key) ?? null;
}

/** {@link stringField} of a value that may be no object at all. */
export function stringFieldOf(v: unknown, key: string): string | undefined {
  const r = asRecord(v);
  return r === undefined ? undefined : stringField(r, key);
}
