/** An object that is neither `null` nor an array. A `Date`, a `Map` or a class instance counts too. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `v` when {@link isRecord} holds, else `undefined`. */
export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return isRecord(v) ? v : undefined;
}

/**
 * A stored JSON column read as an object. A NULL column, text that does not parse, and a value that
 * is not an object (an array included) all answer `null`.
 */
export function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return isRecord(v) ? v : null;
  } catch {
    return null;
  }
}

/** `v` when {@link isRecord} holds, else an empty record: every field of it reads as absent. */
export function recordOrEmpty(v: unknown): Record<string, unknown> {
  return isRecord(v) ? v : {};
}

/** A plain object (prototype `Object.prototype` or `null`): not an array, class instance or box. */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!isRecord(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** An OWN entry of `table`, never one its prototype holds (`constructor`, `toString`): keys come from outside. */
export function ownValue<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** {@link ownValue} of a value that may be no object at all; an array counts as one here. */
export function ownValueOfAny(v: unknown, key: string): unknown {
  return typeof v === "object" && v !== null && Object.hasOwn(v, key)
    ? Reflect.get(v, key)
    : undefined;
}

/** {@link parseJsonObject}, with an empty object for everything that is none. */
export function jsonObjectOrEmpty(raw: string | null): Record<string, unknown> {
  return parseJsonObject(raw) ?? {};
}

/**
 * Sets `key` as an OWN property. A plain assignment of `__proto__` would set the prototype instead and lose the
 * entry, and the key is external data.
 */
export function setOwnValue(out: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
}

/** The entries of `v` that `read` accepts. An entry it refuses is dropped, not the whole record. */
export function mapEntries<T>(
  v: unknown,
  read: (entry: unknown) => T | undefined,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [key, entry] of Object.entries(recordOrEmpty(v))) {
    const value = read(entry);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** {@link parseJsonObject}, for a caller whose "nothing" is `undefined`. */
export function jsonObjectOrUndefined(text: string): Record<string, unknown> | undefined {
  return parseJsonObject(text) ?? undefined;
}
