// The one test of "a plain object" the write door's input checks share.

/** A plain object (prototype `Object.prototype` or `null`): not an array, class instance or box. */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
