import { FORMAT_INVISIBLE_RANGES, rangesRegExp } from "./invisible-text.ts";

const BREAK_RE = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;
const INVISIBLE_RE = rangesRegExp(FORMAT_INVISIBLE_RANGES);
// U+2800 is the empty Braille cell: a symbol to Unicode, a blank to a reader.
const BLANK_RE = /[\s\u2800]+/gu;

/**
 * Somebody else's text as one line to read, of at most `max` characters (an ellipsis marks a cut). Line
 * breaks, control characters and every run of blanks become one space, so the text can neither begin a
 * line of its own nor push its end to the start of one; what renders as nothing is dropped.
 */
export function oneLine(s: string, max: number): string {
  const flat = s.replace(BREAK_RE, " ").replace(INVISIBLE_RE, "").replace(BLANK_RE, " ").trim();
  const characters = Array.from(flat);
  return characters.length <= max ? flat : `${characters.slice(0, max - 1).join("")}…`;
}
