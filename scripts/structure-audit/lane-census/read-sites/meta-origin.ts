/** Decides where a `meta` variable came from: an `item` row, some other table, or unknown. */

import { type BracePair, parameterShadows } from "./shadowing.ts";
import { findMatchingDelimiter, skipStringOrTemplate } from "./source-scan.ts";
import type { NonItemRead, ReadTriple } from "./types.ts";

/**
 * Where one file's JS-side reads land: `out` for item reads, `nonItem` for R5's not-item verdicts.
 * `braces` is the file's `{…}` pair list, computed at most once (lazily, only when a declaration
 * actually needs a scope check) and shared by the whole-file and helper-body passes.
 */
export type JsReadSink = {
  readonly file: string;
  readonly out: ReadTriple[];
  readonly nonItem: NonItemRead[];
  braces: readonly BracePair[] | undefined;
};

export type MetaOrigin = "item" | "not-item";

/**
 * Initializer text that marks an `item` row's metadata: a `.metadata`/`.rawMeta` dereference or a
 * `…Metadata(` / `metadata(` parser call. Built fresh per call (this directory's convention).
 */
function itemOriginRegex(): RegExp {
  return /\.(?:metadata|rawMeta)\b|(?:^|[^A-Za-z0-9_$])metadata\s*\(|[A-Za-z0-9_$]Metadata\s*\(/;
}

/**
 * R5 (amended by controller Ruling B): decides whether the `meta`/`metadata` identifier read at
 * `index` holds an `item` row's metadata. Dotted receivers (`row.metadata[...]`) always do.
 * Otherwise the NEAREST preceding, still-in-scope `const|let|var <name> … = <init>` decides:
 * - an initializer showing item origin (`itemOriginRegex`) → item;
 * - an object/array LITERAL initializer (`{…}`/`[…]`, optionally `as …`) → item — a builder-local
 *   being read is item metadata being authored, and dropping it would be a silent miss;
 * - any other initializer → not-item.
 * No in-scope declaration, or one with no initializer (a parameter, `let x;`, `for (const x of …)`)
 * → item, so a real read is never dropped silently. A parameter list that rebinds `name` between
 * the declaration and the read (shadowing) also → item, for the same reason.
 */
export function metaOrigin(
  src: string,
  index: number,
  name: string,
  dotted: boolean,
  sink: JsReadSink,
): MetaOrigin {
  if (dotted) return "item";
  const declRe = new RegExp(`\\b(?:const|let|var)\\s+${name}\\b\\s*(?::[^=;]*)?(=)?`, "g");
  let last: RegExpExecArray | null = null;
  let m = declRe.exec(src);
  while (m !== null && m.index < index) {
    // Scope check: a declaration whose smallest enclosing `{…}` closed before `index` cannot
    // bind the name at `index` (a sibling function's local) — skip it.
    if (declStillInScope(braceCache(src, sink), m.index, index)) last = m;
    m = declRe.exec(src);
  }
  // A destructuring declaration binding `name` (`const { metadata: meta } = row`) that is in
  // scope and comes AFTER the plain declaration shadows it — always item (fail-safe: what the
  // pattern pulls apart is unknown, so the read is kept).
  const destructured = lastDestructuringBinding(src, index, name, sink);
  if (destructured !== -1 && (last === null || destructured > last.index)) return "item";
  if (last === null || last[1] === undefined) return "item";
  if (parameterShadows(src, last.index, index, name)) return "item";
  const initStart = last.index + last[0].length;
  if (isLiteralInitializer(src, initStart)) return "item";
  const semi = src.indexOf(";", initStart);
  const init = src.slice(initStart, semi === -1 ? Math.min(src.length, initStart + 300) : semi);
  return itemOriginRegex().test(init) ? "item" : "not-item";
}

/**
 * The index of the nearest `const|let|var { … } ` / `[ … ]` destructuring declaration before
 * `useIndex`, still in scope there, whose pattern BINDS `name` — as a shorthand (`{ meta }`), a
 * rename target (`{ metadata: meta }`), a default (`{ meta = {} }`) or an array element
 * (`[meta]`); a bare property KEY (`{ meta: m }`) binds `m`, not `name`, and does not count.
 * -1 when there is none.
 */
function lastDestructuringBinding(
  src: string,
  useIndex: number,
  name: string,
  sink: JsReadSink,
): number {
  const headRe = /\b(?:const|let|var)\s*([{[])/g;
  const bindsRe = new RegExp(`(?<![A-Za-z0-9_$.])${name}\\b(?!\\s*:)`);
  let found = -1;
  let m = headRe.exec(src);
  while (m !== null && m.index < useIndex) {
    const open = m.index + m[0].length - 1;
    const opener = m[1] === "[" ? "[" : "{";
    const close = findMatchingDelimiter(src, open, opener, opener === "[" ? "]" : "}");
    if (
      close !== -1 &&
      close < useIndex &&
      bindsRe.test(src.slice(open + 1, close)) &&
      declStillInScope(braceCache(src, sink), m.index, useIndex)
    ) {
      found = m.index;
    }
    m = headRe.exec(src);
  }
  return found;
}

/**
 * Ruling B: whether the initializer starting at `initStart` is exactly an object/array literal,
 * optionally followed by an `as …` cast, up to its statement's `;`. `{} ?? x` or `[a].map(f)` is
 * NOT a bare literal — the expression's value is whatever the rest computes.
 */
function isLiteralInitializer(src: string, initStart: number): boolean {
  let i = initStart;
  while (i < src.length && /\s/.test(src[i] ?? "")) i++;
  const open = src[i];
  if (open !== "{" && open !== "[") return false;
  const close = findMatchingDelimiter(src, i, open, open === "{" ? "}" : "]");
  if (close === -1) return false;
  const semi = src.indexOf(";", close);
  const rest = src.slice(close + 1, semi === -1 ? src.length : semi).trim();
  return rest === "" || /^as\b/.test(rest);
}

/** `sink.braces`, computed on first use. */
function braceCache(src: string, sink: JsReadSink): readonly BracePair[] {
  if (sink.braces === undefined) sink.braces = collectBracePairs(src);
  return sink.braces;
}

/**
 * Every matched `{…}` pair in `src`, skipping strings and templates (so a brace inside a literal
 * never unbalances the scan). The same brace walk as `writer-emissions.ts`'s
 * `findEnclosingBraceRange`, copied per this directory's convention and turned inside out: it
 * records every pair once, so each declaration's scope check is a list lookup, not a rescan.
 */
function collectBracePairs(src: string): readonly BracePair[] {
  const pairs: BracePair[] = [];
  const stack: number[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipStringOrTemplate(src, i);
      continue;
    }
    if (ch === "{") stack.push(i);
    else if (ch === "}") {
      const start = stack.pop();
      if (start !== undefined) pairs.push({ start, end: i });
    }
    i++;
  }
  return pairs;
}

/**
 * Whether a declaration at `declIndex` can still bind its name at `useIndex`: true when no `{…}`
 * pair encloses the declaration (module scope), or the SMALLEST one that does closes after
 * `useIndex`. A sibling function's local closed before the read and so cannot reach it.
 */
function declStillInScope(
  pairs: readonly BracePair[],
  declIndex: number,
  useIndex: number,
): boolean {
  let best: BracePair | undefined;
  for (const p of pairs) {
    if (p.start < declIndex && p.end > declIndex) {
      if (best === undefined || p.end - p.start < best.end - best.start) best = p;
    }
  }
  return best === undefined || best.end > useIndex;
}
