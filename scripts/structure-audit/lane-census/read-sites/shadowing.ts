/** Tells whether a function parameter hides an outer binding of the same name at a read site. */

import { findMatchingDelimiter, skipStringOrTemplate, skipWhitespace } from "./source-scan.ts";

/** One matched `{…}` pair: the absolute indices of its `{` and `}`. */
export type BracePair = { readonly start: number; readonly end: number };

/** Control-flow keywords whose `(…) {` is a condition, not a parameter list. */
const NON_BINDING_PAREN_KEYWORDS: readonly string[] = ["if", "while", "for", "switch", "with"];

/**
 * Whether some function head opening between `declIndex` and `useIndex` names `name` among its
 * parameters AND its body contains `useIndex` — i.e. the read sees a parameter, not the earlier
 * declaration. Covers `function f(meta)` / a method `m(meta) {` / `catch (meta) {` / an arrow
 * `(meta) =>` or `(meta): T =>`, plus the paren-less arrow `meta =>`. Fail-safe: anything this
 * finds makes the read an item read.
 */
export function parameterShadows(
  src: string,
  declIndex: number,
  useIndex: number,
  name: string,
): boolean {
  const nameRe = new RegExp(`\\b${name}\\b`);
  let i = declIndex;
  while (i < useIndex) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipStringOrTemplate(src, i);
      continue;
    }
    if (ch === "(") {
      const close = findMatchingDelimiter(src, i, "(", ")");
      if (close !== -1 && close < useIndex && nameRe.test(src.slice(i + 1, close))) {
        const body = functionBodyAfter(src, close, precedingWord(src, i));
        if (body !== undefined && body.start <= useIndex && useIndex <= body.end) return true;
      }
    }
    i++;
  }
  const bareArrow = new RegExp(`(?:^|[^A-Za-z0-9_$.])${name}\\s*=>`, "g");
  bareArrow.lastIndex = declIndex;
  let m = bareArrow.exec(src);
  while (m !== null && m.index < useIndex) {
    const body = arrowBody(src, m.index + m[0].length);
    if (body.start <= useIndex && useIndex <= body.end) return true;
    m = bareArrow.exec(src);
  }
  return false;
}

/** The identifier immediately before `parenIndex` (whitespace skipped), or `""`. */
function precedingWord(src: string, parenIndex: number): string {
  let j = parenIndex - 1;
  while (j >= 0 && /\s/.test(src[j] ?? "")) j--;
  const end = j + 1;
  while (j >= 0 && /[A-Za-z0-9_$]/.test(src[j] ?? "")) j--;
  return src.slice(j + 1, end);
}

/**
 * The body span of the function whose parameter list closes at `closeParen`, or `undefined` when
 * that `(…)` is not a parameter list. After the `)`: an optional `: ReturnType` (skipped by
 * `skipReturnType`, so a `{` INSIDE the type — `Promise<{ a: T }>`, `: { a: T } =>` — is never
 * taken as the body), then either `=>` (an arrow — block or expression body) or `{` (a
 * function/method/`catch` block).
 */
function functionBodyAfter(
  src: string,
  closeParen: number,
  keyword: string,
): BracePair | undefined {
  let i = skipWhitespace(src, closeParen + 1);
  if (src[i] === ":") {
    const afterType = skipReturnType(src, i + 1);
    if (afterType === -1) return undefined;
    i = afterType;
  }
  if (src.startsWith("=>", i)) return arrowBody(src, i + 2);
  if (src[i] !== "{" || NON_BINDING_PAREN_KEYWORDS.includes(keyword)) return undefined;
  const end = findMatchingDelimiter(src, i, "{", "}");
  if (end === -1) return undefined;
  return { start: i, end };
}

/**
 * Walks a return-type annotation starting at `from` (just past its `:`) with bracket-depth
 * tracking over `<>`, `{}`, `()` and `[]` (string-aware), and returns the index of the first `=>`
 * or body `{` at depth 0 after it, or -1 when neither appears. A `{` at depth 0 that OPENS a type
 * (the annotation's first token, or one following `|`, `&`, `,` or `?`/`:` of a conditional type)
 * is an object-literal type and is descended into rather than taken as the body; a `=>` inside the
 * type (a function type nested in `<…>`/`(…)`) is consumed as one token so its `>` never closes an
 * angle bracket.
 */
function skipReturnType(src: string, from: number): number {
  let depth = 0;
  let expectingType = true;
  let i = from;
  while (i < src.length) {
    const ch = src[i] ?? "";
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipStringOrTemplate(src, i);
      expectingType = false;
      continue;
    }
    if (ch === "=" && src[i + 1] === ">") {
      if (depth === 0) return i;
      i += 2;
      expectingType = true;
      continue;
    }
    if (ch === "{" && depth === 0 && !expectingType) return i;
    if (ch === "<" || ch === "{" || ch === "(" || ch === "[") {
      depth++;
      expectingType = true;
    } else if (ch === ">" || ch === "}" || ch === ")" || ch === "]") {
      if (depth > 0) depth--;
      expectingType = false;
    } else {
      expectingType = "|&,?:".includes(ch);
    }
    i++;
  }
  return -1;
}

/**
 * An arrow's body starting at `from` (just past `=>`): a `{…}` block, or an expression running to
 * the first `;`, `,` or unmatched closer at its own depth.
 */
function arrowBody(src: string, from: number): BracePair {
  const start = skipWhitespace(src, from);
  if (src[start] === "{") {
    const end = findMatchingDelimiter(src, start, "{", "}");
    return { start, end: end === -1 ? src.length : end };
  }
  let depth = 0;
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipStringOrTemplate(src, i);
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) break;
      depth--;
    } else if ((ch === ";" || ch === ",") && depth === 0) break;
    i++;
  }
  return { start, end: i };
}
