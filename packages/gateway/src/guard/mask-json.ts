/**
 * The JSON side of `maskForAgent`: what is masked is what goes on the wire. `toJsonTree` turns any value into
 * the plain tree `JSON.stringify` would serialize (`toJSON` called with its key, boxed primitives unboxed, every
 * other object by its own enumerable string keys, prototype ignored) and collects every string and key in it;
 * `replaceStrings` copies that tree with the masked strings swapped in.
 */

/** Sets an own enumerable property, so a `__proto__` key stays a key instead of setting the prototype. */
function defineKey(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function hasToJson(value: object): value is { toJSON: (key: string) => unknown } {
  return typeof (value as { toJSON?: unknown }).toJSON === "function";
}

/** The value as `JSON.stringify` sees it before recursing: `toJSON` applied, boxed primitives unboxed. */
function jsonView(value: unknown, key: string): unknown {
  let v = value;
  if (v !== null && typeof v === "object" && hasToJson(v)) v = v.toJSON(key);
  if (v instanceof String || v instanceof Number || v instanceof Boolean) return v.valueOf();
  return v;
}

/**
 * A plain copy of `value` (arrays and plain objects only) as JSON would serialize it, adding every string value
 * and object key to `strings`. Shared and cyclic references stay shared.
 */
export function toJsonTree(
  value: unknown,
  strings: Set<string>,
  key = "",
  memo: WeakMap<object, unknown> = new WeakMap(),
): unknown {
  const v = jsonView(value, key);
  if (typeof v === "string") {
    strings.add(v);
    return v;
  }
  if (v === null || typeof v !== "object") return v;
  const done = memo.get(v);
  if (done !== undefined) return done;
  if (Array.isArray(v)) {
    const arr: unknown[] = [];
    memo.set(v, arr);
    // An index loop, not `forEach`: a hole is visited as `undefined` and serializes as `null` in its place.
    for (let i = 0; i < v.length; i++) arr.push(toJsonTree(v[i], strings, String(i), memo));
    return arr;
  }
  const obj: Record<string, unknown> = {};
  memo.set(v, obj);
  const src = v as Record<string, unknown>;
  for (const k of Object.keys(src)) {
    strings.add(k);
    defineKey(obj, k, toJsonTree(src[k], strings, k, memo));
  }
  return obj;
}

/** `key`, or `key#2`, `key#3`… when the copy already has it (two keys masked to one stand-in keep both entries). */
function freeKey(obj: Record<string, unknown>, key: string): string {
  if (!Object.hasOwn(obj, key)) return key;
  let n = 2;
  while (Object.hasOwn(obj, `${key}#${n}`)) n++;
  return `${key}#${n}`;
}

/** A copy of a `toJsonTree` tree with each string and key replaced through `masked`. */
export function replaceStrings(
  tree: unknown,
  masked: ReadonlyMap<string, string>,
  memo: WeakMap<object, unknown> = new WeakMap(),
): unknown {
  if (typeof tree === "string") return masked.get(tree) ?? tree;
  if (tree === null || typeof tree !== "object") return tree;
  const done = memo.get(tree);
  if (done !== undefined) return done;
  if (Array.isArray(tree)) {
    const arr: unknown[] = [];
    memo.set(tree, arr);
    for (const item of tree as unknown[]) arr.push(replaceStrings(item, masked, memo));
    return arr;
  }
  const obj: Record<string, unknown> = {};
  memo.set(tree, obj);
  const src = tree as Record<string, unknown>;
  for (const k of Object.keys(src)) {
    defineKey(obj, freeKey(obj, masked.get(k) ?? k), replaceStrings(src[k], masked, memo));
  }
  return obj;
}
