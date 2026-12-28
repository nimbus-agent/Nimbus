/** Reading one value of an approval payload: a value of the wrong type reads as absent. */

export function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

export function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** A string that says something: the empty string reads as absent too. */
export function asText(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

export function readStringField(record: Record<string, unknown>, key: string): string | undefined {
  return asString(record[key]);
}

export function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
}
