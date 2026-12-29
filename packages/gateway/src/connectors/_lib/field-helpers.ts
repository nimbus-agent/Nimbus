import { asRecord, stringField } from "../unknown-record.ts";

/*
 * Field readers shared by the connector mapping layer (`*-mapping.ts`) and by the
 * syncs that normalise a configured base URL (`*-sync.ts`). Each one encodes
 * exactly the rule of the private copies it replaced, so moving a connector onto
 * one of these leaves what that connector indexes unchanged. A reader that needs
 * a DIFFERENT rule gets its own function rather than a flag on one of these.
 */

/**
 * The non-empty `field` values of an array of tag OBJECTS, in input order —
 * `[{ name: "infra" }]` by default; Zotero's tags carry the label in `tag`.
 *
 * A non-array yields `[]`. An entry is skipped when it is not a plain object
 * (a bare string included) or when its `field` is absent, not a string, or
 * empty. Tags that may arrive as either strings or objects need a different
 * reader (`stackoverflow-question-mapping.ts` has one).
 */
export function namedTags(raw: unknown, field = "name"): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const names: string[] = [];
  for (const t of raw) {
    const row = asRecord(t);
    if (row === undefined) {
      continue;
    }
    const name = stringField(row, field);
    if (name !== undefined && name !== "") {
      names.push(name);
    }
  }
  return names;
}

/**
 * A date text (ISO-8601, RFC 3339) as epoch milliseconds, or `null` when `value` is not a string or
 * holds no readable date. A number is not a date text and yields `null`.
 */
export function parseIsoMs(value: unknown): number | null {
  if (typeof value !== "string") {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * `row[key]` truncated toward zero when it is a finite number, else `null`, so a
 * line number that arrives as `12.7` reads as `12`. A numeric STRING (`"12"`) is
 * not a number here and yields `null`.
 */
export function pickIntField(row: Record<string, unknown>, key: string): number | null {
  const v = row[key];
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null;
}

/**
 * `value` when it is a string in `set` — an exact, CASE-SENSITIVE match — else
 * `null`. `T` is the literal union that `set` enumerates; the caller keeps the
 * two in step. An upstream that varies the case needs a lowercasing reader
 * instead (`semgrep-finding-mapping.ts`'s `lowerEnum`).
 */
export function pickEnum<T extends string>(value: unknown, set: ReadonlySet<string>): T | null {
  if (typeof value !== "string") {
    return null;
  }
  return set.has(value) ? (value as T) : null;
}

/** The first of `candidates` with something in it, in the order of preference; `null` when none has. */
export function firstNonEmpty(...candidates: ReadonlyArray<string | null>): string | null {
  return candidates.find((c) => c !== null && c !== "") ?? null;
}

/** A whole number that is not negative (a count, a line number), else `null`. */
export function pickWholeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** {@link parseIsoMs} of a text that may stand in white space. */
export function parseTrimmedIsoMs(value: unknown): number | null {
  return typeof value === "string" ? parseIsoMs(value.trim()) : null;
}

/** The first readable date among the fields `keys`, as epoch milliseconds. */
export function firstTimeOf(
  rec: Record<string, unknown>,
  keys: readonly string[],
  fallback: number,
): number {
  for (const k of keys) {
    const t = parseIsoMs(rec[k]);
    if (t !== null) return t;
  }
  return fallback;
}

/** The later of two date texts; the second when either cannot be read. */
export function laterIso(a: string, b: string): string {
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/** The id at the end of a resource name (`projects/p/models/<id>`); a name without a slash is the id. */
export function lastNameSegment(name: string): string {
  return name.slice(name.lastIndexOf("/") + 1);
}

/** The extension of a file name in lower case, dot included; "" without a dot. */
export function lowerExtensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot < 0 ? "" : fileName.slice(dot).toLowerCase();
}
