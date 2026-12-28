import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { HoneytokenPart } from "./decoy.ts";

/**
 * Finds planted decoys in text (I69). Synchronous and pure over the set `setActiveHoneytokens` holds, so it can run
 * inside the log hook and the spawn environment builder. With no decoy planted it returns at once.
 *
 * A text is read as it is and, when it holds a `%` or a backslash, once more with percent-encoding and JSON escapes
 * decoded. A decoy that was split, encoded another way or encrypted is not found (a stated bound).
 */

/** Neutral on purpose: an agent that is shown it must not learn which line of a file is the fake one. */
export const HONEYTOKEN_PLACEHOLDER = "[REDACTED]";

/** One registered value: what the store holds. `hash` is lower-case hex. */
export interface RegisteredValue {
  readonly hash: string;
  readonly honeytokenId: string;
  readonly part: HoneytokenPart;
}

interface ActiveSet {
  readonly salt: Uint8Array;
  readonly byHash: ReadonlyMap<string, string>;
  readonly shapes: readonly RegExp[];
}

/** Lookaheads, so a real-looking prefix just before a decoy cannot hide it. */
const SHAPES: Readonly<Record<HoneytokenPart, RegExp>> = Object.freeze({
  github_token: /(?=(ghp_[A-Za-z0-9]{36}))/g,
  aws_key_id: /(?=(AKIA[A-Z2-7]{16}))/g,
  aws_secret: /(?<![A-Za-z0-9])(?=([A-Za-z0-9]{40})(?![A-Za-z0-9]))/g,
});
const ALL_HEX = /^[0-9a-f]+$/i;

let active: ActiveSet | undefined;

export function honeytokenHash(salt: Uint8Array, value: string): Uint8Array {
  return blake3(new TextEncoder().encode(value), { key: salt });
}

/** The decoys to look for from now on; `undefined` or none stops the looking. */
export function setActiveHoneytokens(
  salt: Uint8Array | undefined,
  values: readonly RegisteredValue[] = [],
): void {
  if (salt === undefined || values.length === 0) {
    active = undefined;
    return;
  }
  active = {
    salt,
    byHash: new Map(values.map((v) => [v.hash, v.honeytokenId])),
    shapes: [...new Set(values.map((v) => v.part))].map((part) => SHAPES[part]),
  };
}

export function honeytokensActive(): boolean {
  return active !== undefined;
}

/** One sighting: which decoy, and where its characters stand in the original text. */
interface Hit {
  readonly honeytokenId: string;
  readonly start: number;
  readonly end: number;
}

interface View {
  readonly text: string;
  /** Original offset of each character, and of the end; absent when the view is the text itself. */
  readonly at?: Uint32Array;
}

const ESCAPE = /%([0-9A-Fa-f]{2})|\\u([0-9A-Fa-f]{4})|\\([\\/"'bfnrt])/g;
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/** `text` decoded, with the original offset of every character. Never throws: what is no escape stays. */
function decodedView(text: string): View {
  const at = new Uint32Array(text.length + 1);
  let out = "";
  let from = 0;
  const copyTo = (to: number): void => {
    for (let i = from; i < to; i++) at[out.length + i - from] = i;
    out += text.slice(from, to);
  };
  for (const m of text.matchAll(ESCAPE)) {
    copyTo(m.index);
    at[out.length] = m.index;
    const code = m[1] ?? m[2];
    const simple = m[3] ?? "";
    out +=
      code === undefined
        ? (SIMPLE_ESCAPES[simple] ?? simple)
        : String.fromCodePoint(Number.parseInt(code, 16));
    from = m.index + m[0].length;
  }
  copyTo(text.length);
  at[out.length] = text.length;
  return { text: out, at };
}

function hitsIn(view: View, set: ActiveSet): Hit[] {
  const hits: Hit[] = [];
  for (const shape of set.shapes) {
    for (const m of view.text.matchAll(shape)) {
      const value = m[1] ?? "";
      if (ALL_HEX.test(value)) continue;
      const honeytokenId = set.byHash.get(bytesToHex(honeytokenHash(set.salt, value)));
      if (honeytokenId === undefined) continue;
      const end = m.index + value.length;
      hits.push({
        honeytokenId,
        start: view.at?.[m.index] ?? m.index,
        end: view.at?.[end] ?? end,
      });
    }
  }
  return hits;
}

function hitsOf(text: string): Hit[] {
  if (active === undefined || text.length < 20) return [];
  const hits = hitsIn({ text }, active);
  if (text.includes("%") || text.includes("\\")) hits.push(...hitsIn(decodedView(text), active));
  return hits;
}

/** The ids of the decoys `text` holds, each once. */
export function findHoneytokens(text: string): readonly string[] {
  return [...new Set(hitsOf(text).map((h) => h.honeytokenId))];
}

/** `text` with every decoy replaced where it stands; the same string when there is none. */
export function redactHoneytokens(text: string): string {
  const hits = hitsOf(text).sort((a, b) => a.start - b.start || b.end - a.end);
  let out = "";
  let from = 0;
  for (const h of hits) {
    if (h.start < from) continue;
    out += text.slice(from, h.start) + HONEYTOKEN_PLACEHOLDER;
    from = h.end;
  }
  return from === 0 ? text : out + text.slice(from);
}

/** What is walked inside a value: an error's text is on no enumerable property. */
function entriesOf(value: object): [string, unknown][] {
  if (ArrayBuffer.isView(value)) return [];
  const own = Object.entries(value);
  return value instanceof Error
    ? [["name", value.name], ["message", value.message], ["stack", value.stack], ...own]
    : own;
}

/** Every string inside `value`, object keys included. A cycle is walked once; binary data is not read. */
function* stringsIn(value: unknown, seen: Set<object>): Generator<string> {
  if (typeof value === "string") yield value;
  if (value instanceof URL) yield value.href;
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  for (const [k, v] of entriesOf(value)) {
    if (!Array.isArray(value)) yield k;
    yield* stringsIn(v, seen);
  }
}

/** `findHoneytokens` over every string of a JSON-like value. */
export function findHoneytokensIn(value: unknown): readonly string[] {
  if (active === undefined) return [];
  const found = new Set<string>();
  for (const s of stringsIn(value, new Set())) for (const id of findHoneytokens(s)) found.add(id);
  return [...found];
}

/** `wanted`, or `wanted#2`, `wanted#3`, ...: the first of them `taken` has no property of. */
function freeKey(taken: object, wanted: string): string {
  let key = wanted;
  let copy = 1;
  while (Object.hasOwn(taken, key)) {
    copy += 1;
    key = `${wanted}#${String(copy)}`;
  }
  return key;
}

function redactedCopy(value: unknown, copies: Map<object, unknown>): unknown {
  if (typeof value === "string") return redactHoneytokens(value);
  // Its text is on no property of its own, and it is written as its address wherever it is written.
  if (value instanceof URL) return redactHoneytokens(value.href);
  if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) return value;
  const known = copies.get(value);
  if (known !== undefined) return known;
  if (Array.isArray(value)) {
    const list: unknown[] = [];
    copies.set(value, list);
    for (const v of value) list.push(redactedCopy(v, copies));
    return list;
  }
  const out: Record<string, unknown> = {};
  copies.set(value, out);
  const read = new Set<string>();
  for (const [k, v] of entriesOf(value)) {
    // An error can list its name, message or stack a second time.
    if (read.has(k)) continue;
    read.add(k);
    // Defined, not assigned: a key named `__proto__` stays a key.
    Object.defineProperty(out, freeKey(out, redactHoneytokens(k)), {
      value: redactedCopy(v, copies),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

/** A plain copy of a JSON-like value with every decoy replaced; the same value when there is none. */
export function redactHoneytokensIn<T>(value: T): T {
  return findHoneytokensIn(value).length === 0 ? value : (redactedCopy(value, new Map()) as T);
}
