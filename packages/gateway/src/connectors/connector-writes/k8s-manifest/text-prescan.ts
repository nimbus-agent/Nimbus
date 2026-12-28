// The scan of a manifest's text that runs before any YAML parser sees it.

import { K8S_INPUT_REFUSALS, K8S_LIMITS } from "../k8s-limits.ts";

// ---------------------------------------------------------------------------------------------
// The lexical pre-scan

/**
 * The BMP ranges go-yaml reads as plain printable content (inclusive), with the line and paragraph
 * separators U+2028/U+2029 and the BOM U+FEFF left out, and everything from U+0080 to U+009F (C1
 * controls, NEL among them) and U+FFFE/U+FFFF. The same table as the connector's.
 */
const PRINTABLE_RANGES: readonly (readonly [number, number])[] = [
  [0x0a, 0x0a],
  [0x20, 0x7e],
  [0xa0, 0x2027],
  [0x202a, 0xd7ff],
  [0xe000, 0xfefe],
  [0xff00, 0xfffd],
];

export function hasOnlyPrintable(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i) ?? 0;
    if (cp > 0xffff) {
      i += 2;
      continue;
    }
    const ok =
      PRINTABLE_RANGES.some(([from, to]) => cp >= from && cp <= to) ||
      // CRLF is a line break; a lone CR is one to go-yaml and not to a reader that splits on LF.
      (cp === 0x0d && text.codePointAt(i + 1) === 0x0a);
    if (!ok) return false;
    i += 1;
  }
  return true;
}

/** A value may not START with these: anchor, alias, tag, flow collection, reserved, directive. */
const FORBIDDEN_START = "&*!{[]},?@`%";
const DOC_SEPARATOR = /^---(?: +(?:#.*)?)?$/;

function skipSpaces(s: string, from: number): number {
  let i = from;
  while (s[i] === " ") i++;
  return i;
}

/** Whether `s[i]` is a `:` that is a mapping indicator (followed by a space or the line end). */
function isIndicatorAt(s: string, i: number): boolean {
  return s[i] === ":" && (i + 1 === s.length || s[i + 1] === " ");
}

/** The index just past the closing quote of the quoted scalar at `s[0]`, or -1 when it does not close here. */
function quotedEnd(s: string): number {
  const quote = s[0];
  for (let i = 1; i < s.length; i++) {
    const c = s[i];
    if (quote === '"' && c === "\\") {
      i++;
      continue;
    }
    if (c === quote) {
      if (quote === "'" && s[i + 1] === "'") {
        i++;
        continue;
      }
      return i + 1;
    }
  }
  return -1;
}

/** Index of the `:` that ends a plain key in `body`, or -1 when the line has no key. */
function plainKeyEnd(body: string): number {
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "#" && (i === 0 || body[i - 1] === " ")) return -1;
    if (isIndicatorAt(body, i)) return i;
  }
  return -1;
}

/** Whether a value (the text after a key or a dash) is one the readers could disagree on. */
function valueRefused(raw: string): boolean {
  const v = raw.slice(skipSpaces(raw, 0));
  if (v === "" || v.startsWith("#")) return false;
  if (FORBIDDEN_START.includes(v[0] ?? "") || v.startsWith("<<")) return true;
  if (v.startsWith('"') || v.startsWith("'")) return quotedEnd(v) === -1;
  return false;
}

/** What a line's text holds after any `- ` entries: the body, and the column its content starts at. */
function afterDashes(rest: string, indent: number): { body: string; column: number } {
  let body = rest;
  let column = indent;
  while (body === "-" || body.startsWith("- ")) {
    const next = skipSpaces(body, 1);
    column += next;
    body = body.slice(next);
  }
  return { body, column };
}

/**
 * Whether one non-blank, non-comment line of a document holds a form the connector's scanner
 * refuses: a value or a line starting with an anchor, alias, tag, flow indicator or `<<`, or an
 * unclosed quote. Also reports whether the line opens a block scalar (and at which column).
 */
function lineRefusal(
  rest: string,
  indent: number,
): { refused: boolean; blockColumn?: number | undefined } {
  const { body, column } = afterDashes(rest, indent);
  if (body === "") return { refused: false };
  const first = body[0] ?? "";
  if (FORBIDDEN_START.includes(first) || body.startsWith("<<") || isIndicatorAt(body, 0)) {
    return { refused: true };
  }
  let value: string;
  if (first === '"' || first === "'") {
    const end = quotedEnd(body);
    if (end === -1) return { refused: true };
    const afterQuote = skipSpaces(body, end);
    value = isIndicatorAt(body, afterQuote) ? body.slice(afterQuote + 1) : body;
  } else {
    const end = plainKeyEnd(body);
    value = end === -1 ? body : body.slice(end + 1);
  }
  if (valueRefused(value)) return { refused: true };
  const v = value.slice(skipSpaces(value, 0));
  const isBlock = v.startsWith("|") || v.startsWith(">");
  return { refused: false, blockColumn: isBlock ? column : undefined };
}

/**
 * Phase 1 of a line: what it is at column 0. A line starting with `---` must be exactly a document
 * separator (else refused); `...` and `%` are refused; anything else is content.
 */
function documentMarker(line: string): "separator" | "refused" | "content" {
  if (line.startsWith("---")) return DOC_SEPARATOR.test(line) ? "separator" : "refused";
  if (line.startsWith("...") || line.startsWith("%")) return "refused";
  return "content";
}

/** Phase 2 of a line: whether it is still the content of the open block scalar (and so skipped). */
function insideBlockScalar(rest: string, indent: number, blockColumn: number | undefined): boolean {
  return blockColumn !== undefined && (rest === "" || indent > blockColumn);
}

/**
 * The lexical pre-scan: true when the text holds a form the connector's scanner refuses and that
 * the gateway therefore never lets a parser interpret. Each line goes through three phases in
 * order: its column-0 document marker (`documentMarker`), the block scalar skip (block content is
 * skipped, as the connector's is: `insideBlockScalar`), and the scan of its content (`lineRefusal`).
 */
export function prescanRefuses(text: string): boolean {
  let blockColumn: number | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const marker = documentMarker(line);
    if (marker === "refused") return true;
    if (marker === "separator") {
      blockColumn = undefined;
      continue;
    }
    const indent = skipSpaces(line, 0);
    const rest = line.slice(indent);
    if (insideBlockScalar(rest, indent, blockColumn)) continue;
    blockColumn = undefined;
    if (rest === "" || rest.startsWith("#")) continue;
    const scanned = lineRefusal(rest, indent);
    if (scanned.refused) return true;
    blockColumn = scanned.blockColumn;
  }
  return false;
}

/** Whether `text` is fit to read at all: a string, non-empty, no NUL, well-formed, at most the byte cap. */
export function manifestTextRefusal(text: unknown): string | undefined {
  if (typeof text !== "string" || text === "") return K8S_INPUT_REFUSALS.manifestInvalid;
  // UTF-16 units never undercount bytes / 3: a cheap bound before the scans below.
  if (text.length > K8S_LIMITS.maxManifestBytes) return K8S_INPUT_REFUSALS.manifestTooLarge;
  if (text.includes("\u0000") || !text.isWellFormed()) return K8S_INPUT_REFUSALS.manifestInvalid;
  if (Buffer.byteLength(text, "utf8") > K8S_LIMITS.maxManifestBytes) {
    return K8S_INPUT_REFUSALS.manifestTooLarge;
  }
  return undefined;
}
