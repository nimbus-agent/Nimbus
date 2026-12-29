/**
 * Readers for a value that nobody has checked yet: a JSON column, a service's reply, a parameter.
 * Each says in its name what comes back for a value of another kind.
 */

const isText = (v: unknown): v is string => typeof v === "string";

export function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function finiteOrUndefined(v: unknown): number | undefined {
  return finiteOrNull(v) ?? undefined;
}

export function integerOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}

export function positiveIntegerOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}

export function isNonNegativeInteger(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

/** A text with something in it. */
export function textOrNull(v: unknown): string | null {
  return isText(v) && v !== "" ? v : null;
}

/**
 * The finite number at `key`. Asked again here even when SQL compared the field already: `json_extract` gives
 * whatever the JSON held, and SQLite sorts every text above every number, so a date text in `merged_at`
 * passes `>= fromMs` for ANY window.
 */
export function finiteFieldOrNull(r: Record<string, unknown>, key: string): number | null {
  return finiteOrNull(r[key]);
}

/** The text at `key`; an empty one means "no value", as the syncs write it. */
export function textFieldOrNull(r: Record<string, unknown>, key: string): string | null {
  return textOrNull(r[key]);
}

export function booleanFieldOrNull(r: Record<string, unknown>, key: string): boolean | null {
  const v = r[key];
  return typeof v === "boolean" ? v : null;
}

export function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(isText);
}

/** The whole list, or nothing when one member is no text. */
export function stringArrayOrUndefined(v: unknown): string[] | undefined {
  return isStringArray(v) ? v : undefined;
}

/** The texts of a list; members of another kind are left out. */
export function textsIn(v: unknown): string[] {
  return Array.isArray(v) ? v.filter(isText) : [];
}

/** {@link textsIn} without the empty ones. */
export function nonEmptyTextsIn(v: unknown): string[] {
  return textsIn(v).filter((s) => s !== "");
}

/** {@link textsIn} of a JSON text; one that does not parse has none. */
export function textsInJson(json: string): string[] {
  try {
    return textsIn(JSON.parse(json));
  } catch {
    return [];
  }
}

/** {@link stringArrayOrUndefined} of a JSON text, so that a damaged one is never a silent empty list. */
export function stringArrayFromJson(json: string): string[] | undefined {
  try {
    return stringArrayOrUndefined(JSON.parse(json));
  } catch {
    return undefined;
  }
}

/** The text at `key` when it holds more than white space; it comes back untrimmed. */
export function nonBlankFieldOrNull(r: Record<string, unknown>, key: string): string | null {
  const v = r[key];
  return isText(v) && v.trim() !== "" ? v : null;
}

/** {@link nonBlankFieldOrNull}, for a field that is left out when there is no value. */
export function nonBlankField(r: Record<string, unknown>, key: string): string | undefined {
  return nonBlankFieldOrNull(r, key) ?? undefined;
}

/** A count from anywhere as a whole number of at least 0; what is not finite is 0. */
export function wholeOrZero(n: number): number {
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

/** The first text of a list that has something in it. */
export function firstTextIn(v: unknown): string | null {
  return nonEmptyTextsIn(v)[0] ?? null;
}

/** A finite number, or a text that holds one ("1234"): how several services report theirs. */
export function numberOrNumericText(v: unknown): number | null {
  if (!isText(v)) return finiteOrNull(v);
  return v.trim() === "" ? null : finiteOrNull(Number(v));
}
