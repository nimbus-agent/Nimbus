/**
 * The line reading behind `unknownSettings`: what is a section header, what is a `key = value` line,
 * and which lines stand inside a value that is still open.
 */

export type HeaderLine = { readonly header: string; readonly isArray: boolean };

/** `open` is the quote that never closed. */
type LineScan = { readonly code: string; readonly text: string; readonly open: string };

/**
 * One pass over a line. `code` is what stands outside strings and comments, `text` the line without
 * its comment. `quotes` names the characters that start a string; `escapes` decides whether a
 * backslash in a `"..."` string takes the next character.
 */
function scanLine(line: string, quotes: string, escapes: boolean): LineScan {
  let open = "";
  let code = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charAt(i);
    if (open !== "") {
      if (escapes && open === '"' && ch === "\\") i += 1;
      else if (ch === open) open = "";
    } else if (ch === "#") {
      return { code, text: line.slice(0, i), open };
    } else if (quotes.includes(ch)) {
      open = ch;
    } else {
      code += ch;
    }
  }
  return { code, text: line, open };
}

/** Escape-aware first, then with the backslash as a literal (`"C:\dev\"`); undefined when neither closes. */
function readLine(line: string, quotes: string): LineScan | undefined {
  const escaped = scanLine(line, quotes, true);
  if (escaped.open === "") return escaped;
  const literal = scanLine(line, quotes, false);
  return literal.open === "" ? literal : undefined;
}

/** A bare part that starts with a letter, then a dot or the end. */
const NAME_START = /^[A-Za-z][A-Za-z0-9_-]*(?:\.|$)/;
const QUOTED_PARTS = /"[^"]*"|'[^']*'/g;

/**
 * The header a trimmed line that starts with `[` declares, by the gateway reader's own rule
 * (`parseHeaderLine` in `layered-merge.ts`), and only when the text also looks like a table name: a
 * row of a list over several lines is a value, which must never be shown.
 */
export function parseHeader(trimmed: string): HeaderLine | undefined {
  const read = readLine(trimmed, '"');
  if (read === undefined) return undefined;
  const text = read.text.trim();
  if (!text.startsWith("[") || !text.endsWith("]")) return undefined;
  const isArray = text.startsWith("[[") && text.endsWith("]]") && text.length >= 4;
  const header = (isArray ? text.slice(2, -2) : text.slice(1, -1)).trim();
  if (header.startsWith("[") || header.endsWith("]") || !NAME_START.test(header)) return undefined;
  return /[,=]/.test(header.replaceAll(QUOTED_PARTS, "")) ? undefined : { header, isArray };
}

/**
 * A value that has not ended: the open brackets, innermost last, and the `"""` or `'''` of a text
 * that is still open inside them, or "".
 */
export type OpenValue = { readonly brackets: readonly string[]; readonly quote: string } | null;

const NOTHING_OPEN: NonNullable<OpenValue> = { brackets: [], quote: "" };

/**
 * Where the text from `from` on goes on after its closing `quote`, or -1. A backslash takes the next
 * character in a `"""` text only; up to two more quotes before the end belong to the text.
 */
function endOfText(line: string, from: number, quote: string): number {
  const escapes = quote === '"""';
  for (let i = from; i < line.length; i += 1) {
    if (escapes && line.charAt(i) === "\\") i += 1;
    else if (line.startsWith(quote, i)) {
      let end = i + 3;
      while (end < i + 5 && line.charAt(end) === quote.charAt(0)) end += 1;
      return end;
    }
  }
  return -1;
}

/** Where a string that starts at `at` goes on after its end, or -1 when it does not end. */
function endOfString(line: string, at: number, escapes: boolean): number {
  const quote = line.charAt(at);
  for (let i = at + 1; i < line.length; i += 1) {
    const ch = line.charAt(i);
    if (escapes && quote === '"' && ch === "\\") i += 1;
    else if (ch === quote) return i + 1;
  }
  return -1;
}

function countBracket(ch: string, brackets: string[]): void {
  if (ch === "[" || ch === "{") brackets.push(ch);
  else if ((ch === "]" && brackets.at(-1) === "[") || (ch === "}" && brackets.at(-1) === "{")) {
    brackets.pop();
  }
}

/** What is open after `line`; undefined when a one-line string in it does not end. */
function feedLine(
  line: string,
  before: NonNullable<OpenValue>,
  escapes: boolean,
): NonNullable<OpenValue> | undefined {
  const brackets = [...before.brackets];
  let quote = before.quote;
  let i = 0;
  while (i < line.length) {
    const ch = line.charAt(i);
    if (quote !== "") {
      i = endOfText(line, i, quote);
      if (i < 0) break;
      quote = "";
    } else if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      quote = line.slice(i, i + 3);
      i += 3;
    } else if (ch === '"' || ch === "'") {
      i = endOfString(line, i, escapes);
      if (i < 0) return undefined;
    } else if (ch === "#") {
      break;
    } else {
      countBracket(ch, brackets);
      i += 1;
    }
  }
  return { brackets, quote };
}

/** Reads the line as `readLine` does; one that cannot be read changes nothing. */
function openAfter(line: string, before: NonNullable<OpenValue>): OpenValue {
  const after = feedLine(line, before, true) ?? feedLine(line, before, false) ?? before;
  return after.quote === "" && after.brackets.length === 0 ? null : after;
}

const BARE_ENTRY = /^[A-Za-z0-9_.-]+\s*=/;

/**
 * Whether `line` belongs to the open value, and what stays open after it. A bare `name = value` line
 * ends an unclosed list from outside; inside `{` the fields look like that.
 */
export function continueValue(
  open: NonNullable<OpenValue>,
  line: string,
): { readonly inside: boolean; readonly open: OpenValue } {
  const inList = open.quote === "" && open.brackets.at(-1) === "[";
  if (inList && BARE_ENTRY.test(line)) return { inside: false, open: null };
  return { inside: true, open: openAfter(line, open) };
}

/**
 * A trimmed `key = value` line. `key` is undefined when the reader would not take the line as an
 * entry (its `"` string never closes) and no text over many lines explains that; what the value
 * opens counts either way. `value` is the rest of the line without its comment.
 */
export function parseEntry(
  trimmed: string,
):
  | { readonly key: string | undefined; readonly value: string; readonly open: OpenValue }
  | undefined {
  const text = readLine(trimmed, '"')?.text;
  const eq = (text ?? trimmed).indexOf("=");
  if (eq <= 0) return undefined;
  const before = trimmed.slice(0, eq);
  if (readLine(before, '"')?.text !== before) return undefined;
  const open = openAfter(trimmed.slice(eq + 1), NOTHING_OPEN);
  const read = text !== undefined || (open !== null && open.quote !== "");
  const value = (text ?? trimmed).slice(eq + 1).trim();
  return { key: read ? before.trim() : undefined, value, open };
}
