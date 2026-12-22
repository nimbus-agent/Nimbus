import { types } from "node:util";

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

/**
 * The value as `JSON.stringify` sees it before recursing: `toJSON` applied to any value it would look one up on
 * (an object, a function or a bigint), boxed primitives unboxed.
 */
function jsonView(value: unknown, key: string): unknown {
  let v = value;
  if ((v !== null && typeof v === "object") || typeof v === "function" || typeof v === "bigint") {
    const toJson: unknown = (v as { toJSON?: unknown }).toJSON;
    if (typeof toJson === "function")
      v = (toJson as (this: unknown, k: string) => unknown).call(v, key);
  }
  return typeof v === "object" && v !== null ? unboxed(v) : v;
}

/**
 * A boxed String, Number, Boolean or BigInt as its primitive; anything else as is. The `types` checks read the
 * internal slot, so a box from another realm is unwrapped and a look-alike is not. As in `JSON.stringify`, a
 * String or Number box is converted (its own `toString` / `valueOf` counts); the other two give what they hold.
 */
function unboxed(obj: object): unknown {
  if (types.isStringObject(obj)) return String(obj);
  if (types.isNumberObject(obj)) return Number(obj);
  if (types.isBooleanObject(obj)) return Boolean.prototype.valueOf.call(obj);
  if (types.isBigIntObject(obj)) return BigInt.prototype.valueOf.call(obj);
  return obj;
}

/** What `JSON.stringify` leaves out of an object and writes as `null` in an array: nothing is sent for it. */
function isUnsent(v: unknown): boolean {
  return v === undefined || typeof v === "function" || typeof v === "symbol";
}

/**
 * A plain copy of `value` (arrays and plain objects only) as JSON would serialize it, adding every string value
 * and object key to `strings`. Shared and cyclic references stay shared. A value JSON sends nothing for (a
 * function, a symbol, `undefined`, after `toJSON`) is `undefined` here: its object key is left out and its array
 * slot is `null`, so the copy never holds a function whose `toJSON` a later `JSON.stringify` would call.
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
  if (isUnsent(v)) return undefined;
  if (v === null || typeof v !== "object") return v;
  const done = memo.get(v);
  if (done !== undefined) return done;
  if (Array.isArray(v)) {
    const arr: unknown[] = [];
    memo.set(v, arr);
    // An index loop, not `forEach`: a hole is visited as `undefined` and serializes as `null` in its place.
    for (let i = 0; i < v.length; i++) arr.push(toJsonTree(v[i], strings, String(i), memo) ?? null);
    return arr;
  }
  const obj: Record<string, unknown> = {};
  memo.set(v, obj);
  const src = v as Record<string, unknown>;
  for (const k of Object.keys(src)) {
    const child = toJsonTree(src[k], strings, k, memo);
    if (child === undefined) continue;
    strings.add(k);
    defineKey(obj, k, child);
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
