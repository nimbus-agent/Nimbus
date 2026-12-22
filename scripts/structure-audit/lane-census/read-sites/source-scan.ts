/** String-aware scanning of source text, for the read-site extraction. */

/**
 * Returns the index of the `close` delimiter matching the `open` delimiter at `openIndex`,
 * respecting single-, double-, and template-quoted strings so a stray brace/paren inside a string
 * literal never unbalances the count. Returns -1 if it never closes.
 */
export function findMatchingDelimiter(
  src: string,
  openIndex: number,
  open: string,
  close: string,
): number {
  let depth = 0;
  let i = openIndex;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const end = findStringLiteralEnd(src, i, ch);
      if (end === -1) return -1;
      i = end + 1;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/**
 * Finds the index of the closing quote matching `quote` at `start`, skipping `\\` escapes. A
 * single-/double-quoted string cannot legitimately span an unescaped newline; a template literal
 * can.
 */
function findStringLiteralEnd(src: string, start: number, quote: string): number {
  if (quote === "`") return findTemplateEnd(src, start);
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i;
    if (quote !== "`" && ch === "\n") return -1;
    i++;
  }
  return -1;
}

/** First non-whitespace index at or after `i`. */
export function skipWhitespace(src: string, i: number): number {
  let j = i;
  while (j < src.length && /\s/.test(src[j] ?? "")) j++;
  return j;
}

/**
 * Index of the backtick that closes the template literal opened at `start`, respecting nested
 * `${ … }` (copied from `writer-emissions.ts`, per this directory's convention), so a backtick
 * inside an interpolation does not end the template early. -1 if it never closes.
 */
function findTemplateEnd(src: string, start: number): number {
  let i = start + 1;
  let interpDepth = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (interpDepth === 0) {
      if (ch === "`") return i;
      if (ch === "$" && src[i + 1] === "{") {
        interpDepth = 1;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (ch === "{") interpDepth++;
    else if (ch === "}") interpDepth--;
    i++;
  }
  return -1;
}

/**
 * Index just past the string/template literal opened at `i`. An unterminated single-/double-quoted
 * string (a stray quote) advances one character rather than swallowing the rest of the file.
 */
export function skipStringOrTemplate(src: string, i: number): number {
  const quote = src[i] ?? "";
  const end = findStringLiteralEnd(src, i, quote);
  return end === -1 ? i + 1 : end + 1;
}

/** 1-indexed line of `index` within `src`, same counting rule as `sql-literals.ts`'s `lineAt`. */
export function lineAtIndex(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (src[i] === "\n") line++;
  }
  return line;
}
