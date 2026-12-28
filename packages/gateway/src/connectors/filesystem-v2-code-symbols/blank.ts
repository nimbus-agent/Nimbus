/**
 * Blanks the strings and comments of a Python or Go source: every character of one becomes a space,
 * line breaks stay, so line numbers and columns still match the original. One pass, linear in the
 * length of the source.
 */

/** The index just past the character a backslash at `i` escapes; an escaped CRLF counts as one. */
function pastEscape(src: string, i: number): number {
  return src[i + 1] === "\r" && src[i + 2] === "\n" ? i + 3 : i + 2;
}

/** The end of a one-line string or rune opened at `i`: past its quote, or at the line's end. */
function endOfQuoted(src: string, i: number): number {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") {
      j = pastEscape(src, j);
    } else if (c === quote) {
      return j + 1;
    } else if (c === "\n") {
      return j;
    } else {
      j += 1;
    }
  }
  return src.length;
}

/** The end of a Python triple-quoted string opened at `i`; a backslash hides the next character. */
function endOfTriple(src: string, i: number): number {
  const close = src.slice(i, i + 3);
  let j = i + 3;
  while (j < src.length) {
    if (src[j] === "\\") {
      j += 2;
    } else if (src.startsWith(close, j)) {
      return j + 3;
    } else {
      j += 1;
    }
  }
  return src.length;
}

/** The index just past the next `close` after `from`, or the end of the source. */
function pastNext(src: string, close: string, from: number): number {
  const at = src.indexOf(close, from);
  return at < 0 ? src.length : at + close.length;
}

function endOfLine(src: string, from: number): number {
  const at = src.indexOf("\n", from);
  return at < 0 ? src.length : at;
}

/** Where the string or comment that opens at `i` ends. */
type SpanEnd = (src: string, i: number) => number;

function pythonSpanEnd(src: string, i: number): number {
  const c = src[i] ?? "";
  if (c === "#") return endOfLine(src, i);
  return src.startsWith(c.repeat(3), i) ? endOfTriple(src, i) : endOfQuoted(src, i);
}

function goSpanEnd(src: string, i: number): number {
  if (src[i] === "`") return pastNext(src, "`", i + 1);
  if (src[i] !== "/") return endOfQuoted(src, i);
  return src[i + 1] === "/" ? endOfLine(src, i) : pastNext(src, "*/", i + 2);
}

function blankSpans(src: string, open: RegExp, spanEnd: SpanEnd): string {
  const out: string[] = [];
  let from = 0;
  open.lastIndex = 0;
  for (let m = open.exec(src); m !== null; m = open.exec(src)) {
    const end = Math.min(spanEnd(src, m.index), src.length);
    out.push(src.slice(from, m.index), src.slice(m.index, end).replaceAll(/[^\r\n]/g, " "));
    from = end;
    open.lastIndex = end;
  }
  out.push(src.slice(from));
  return out.join("");
}

export function blankPython(src: string): string {
  return blankSpans(src, /["'#]/g, pythonSpanEnd);
}

export function blankGo(src: string): string {
  return blankSpans(src, /["'`]|\/[/*]/g, goSpanEnd);
}
