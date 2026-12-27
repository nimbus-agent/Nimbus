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

/** A value that has not ended: the open brackets, innermost last, or an open `"""` / `'''` text. */
export type OpenValue = { readonly brackets: string[] } | { readonly quote: string } | null;

function feedBrackets(line: string, brackets: string[]): void {
  const read = readLine(line, `"'`);
  if (read === undefined) return;
  for (const ch of read.code) {
    if (ch === "[" || ch === "{") brackets.push(ch);
    else if ((ch === "]" && brackets.at(-1) === "[") || (ch === "}" && brackets.at(-1) === "{")) {
      brackets.pop();
    }
  }
}

function openedBy(value: string): OpenValue {
  const quote = value.slice(0, 3);
  if (quote === '"""' || quote === "'''") return value.includes(quote, 3) ? null : { quote };
  const brackets: string[] = [];
  feedBrackets(value, brackets);
  return brackets.length === 0 ? null : { brackets };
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
  if ("quote" in open) return { inside: true, open: line.includes(open.quote) ? null : open };
  if (open.brackets.at(-1) === "[" && BARE_ENTRY.test(line)) return { inside: false, open: null };
  feedBrackets(line, open.brackets);
  return { inside: true, open: open.brackets.length === 0 ? null : open };
}

/**
 * A trimmed `key = value` line. `key` is undefined when the reader would not take the line as an
 * entry (its `"` string never closes); what the value opens counts either way.
 */
export function parseEntry(
  trimmed: string,
): { readonly key: string | undefined; readonly open: OpenValue } | undefined {
  const read = readLine(trimmed, '"');
  const text = (read?.text ?? trimmed).trim();
  const eq = text.indexOf("=");
  if (eq <= 0) return undefined;
  const open = openedBy(text.slice(eq + 1).trim());
  return { key: read === undefined ? undefined : text.slice(0, eq).trim(), open };
}
