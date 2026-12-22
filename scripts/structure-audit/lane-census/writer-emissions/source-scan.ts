/** Delimiter-aware scanning of TypeScript source text: strings, templates, brackets and commas. */

/** Splits `text` on top-level commas only — depth tracked across `(){}[]`, strings/templates skipped whole. */
export function splitTopLevelCommas(text: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let last = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipStringOrTemplate(text, i);
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") {
      depth++;
      i++;
      continue;
    }
    if (ch === "}" || ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (ch === "," && depth === 0) {
      parts.push(text.slice(last, i));
      last = i + 1;
      i++;
      continue;
    }
    i++;
  }
  parts.push(text.slice(last));
  return parts;
}

/** Index of the first `;` at bracket depth 0 from `start`, or `text.length` if the statement never closes. */
export function findTopLevelSemicolon(text: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipStringOrTemplate(text, i);
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") {
      depth++;
      i++;
      continue;
    }
    if (ch === "}" || ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (ch === ";" && depth === 0) {
      return i;
    }
    i++;
  }
  return text.length;
}

/** Count of whitespace characters in `text` starting at `from`. */
export function leadingWhitespace(text: string, from: number): number {
  let n = 0;
  while (from + n < text.length && /\s/.test(text[from + n] ?? "")) n++;
  return n;
}

// ---------------------------------------------------------------------------------------------
// Low-level scanning primitives — local to this file, matching this directory's convention of
// each file carrying its own (rather than a shared, more-tempting-to-misuse-across-scopes) copy.
// ---------------------------------------------------------------------------------------------

/** Index one past the end of the single-/double-quoted string or backtick template starting at `i`. */
export function skipStringOrTemplate(src: string, i: number): number {
  const quote = src[i];
  if (quote === "`") {
    const end = findTemplateEnd(src, i);
    return end === -1 ? src.length : end + 1;
  }
  let j = i + 1;
  while (j < src.length) {
    const ch = src[j];
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === quote) {
      return j + 1;
    }
    if (ch === "\n") {
      return i + 1;
    }
    j++;
  }
  return src.length;
}

/** Index of the backtick that closes the template literal opened at `start`, respecting nested `${ … }`. */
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

/** Index of the `}` matching the `{` at `openIndex`, respecting strings/templates. */
export function findMatchingBrace(src: string, openIndex: number): number {
  return findMatchingDelimiter(src, openIndex, "{", "}");
}

/** Index of the `)` matching the `(` at `openIndex`, respecting strings/templates. */
export function findMatchingParen(src: string, openIndex: number): number {
  return findMatchingDelimiter(src, openIndex, "(", ")");
}

function findMatchingDelimiter(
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
      i = skipStringOrTemplate(src, i);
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

/** 1-indexed line of `index`, counted as newlines seen before it, plus one. */
export function lineAt(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (src[i] === "\n") line++;
  }
  return line;
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
