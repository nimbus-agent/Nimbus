import { GUARD_TEXT_RUN_WORDS } from "./winnow.ts";

export type GuardKind = "email" | "phone" | "name" | "text";

/** One normalized identifier found in a string; `start`/`end` index the ORIGINAL input (used by masking). */
export interface Candidate {
  kind: GuardKind;
  norm: string;
  start: number;
  end: number;
}

// Email: a hand-written scanner (a regex with adjacent overlapping quantifiers backtracks super-linearly on
// long untrusted input). It finds the same matches as /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g.
const EMAIL_LOCAL_RE = /[A-Za-z0-9._%+-]/;
const EMAIL_DOMAIN_RE = /[A-Za-z0-9.-]/;
const ASCII_LETTER_RE = /[A-Za-z]/;
const PHONE_OPENING = /(?:\(?\+|\()?/;
// ONE separator: a space, `.`, `-`, or a parenthesis with an optional neighbour.
const PHONE_SEPARATOR = /(?:[ .-]?\(|\)[ .-]?|[ .-])/;
// A run of digits and separators with an optional leading `+`, `(` or `(+` (so "(+1)415-555-0100" is sliced
// from its opening parenthesis, not from inside it). Digit groups are joined by AT MOST ONE separator.
export const PHONE_RUN_RE = new RegExp(
  String.raw`${PHONE_OPENING.source}\d+(?:${PHONE_SEPARATOR.source}\d+)*`,
  "g",
);
// Name word: combining marks allowed (NFD input); `-`, U+2011, U+2013 and `'`/U+2019 join word parts, but a
// trailing possessive `'s` does not: after the `s` must come a letter, or a joiner that is itself followed by
// a letter ("Smith's-Jones" joins, "Doe's-" and "Doe's" do not).
const APOSTROPHE_JOINER = /['\u2019](?![sS](?![\p{L}\p{M}]|['\u2019\u2011\u2013-][\p{L}\p{M}]))/u;
const DASH_JOINER = /[-\u2011\u2013]/u;
export const NAME_WORD_RE = new RegExp(
  String.raw`\p{Lu}[\p{L}\p{M}]*(?:(?:${APOSTROPHE_JOINER.source}|${DASH_JOINER.source})[\p{L}\p{M}]+)*`,
  "gu",
);
const WORD_RE = /[\p{L}\p{N}\p{M}]+/gu;
const WORD_CHAR_RE = /[\p{L}\p{N}\p{M}]/u;
const nfcLower = (s: string): string => s.toLowerCase().normalize("NFC");
const PHONE_MIN_DIGITS = 9;
const PHONE_MAX_DIGITS = 15;
const PHONE_LOCAL_DIGITS = 10;

interface Span {
  start: number;
  end: number;
}

/** Index just past the run of characters at `from` onward that satisfy `re` (code units; the classes are ASCII). */
function runEnd(text: string, from: number, re: RegExp): number {
  let i = from;
  while (i < text.length && re.test(text.charAt(i))) i++;
  return i;
}

/** End of the email whose `@` is at `at` and whose domain starts at `at + 1`, or -1 when no domain fits. */
function emailEnd(text: string, at: number): number {
  const domainEnd = runEnd(text, at + 1, EMAIL_DOMAIN_RE);
  // The last dot (leaving at least one domain character before it) followed by at least two letters.
  for (let dot = domainEnd - 1; dot > at + 1; dot--) {
    if (text.charAt(dot) !== ".") continue;
    const tldEnd = runEnd(text, dot + 1, ASCII_LETTER_RE);
    if (tldEnd - (dot + 1) >= 2) return tldEnd;
  }
  return -1;
}

function emailCandidates(text: string): Candidate[] {
  const out: Candidate[] = [];
  let from = 0;
  for (let at = text.indexOf("@", from); at !== -1; at = text.indexOf("@", from)) {
    let start = at;
    while (start > from && EMAIL_LOCAL_RE.test(text.charAt(start - 1))) start--;
    const end = start === at ? -1 : emailEnd(text, at);
    if (end === -1) {
      from = at + 1;
      continue;
    }
    out.push({ kind: "email", norm: text.slice(start, end).toLowerCase(), start, end });
    from = end;
  }
  return out;
}

/**
 * True when `s` overlaps one of `spans`, which are sorted by start and never overlap each other (the email
 * scanner's output), so their ends are sorted too: a binary search for the first span ending after `s` starts.
 */
export function overlaps(s: Span, spans: readonly Span[]): boolean {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((spans[mid]?.end ?? 0) <= s.start) lo = mid + 1;
    else hi = mid;
  }
  const first = spans[lo];
  return first !== undefined && first.start < s.end;
}

/** The whole run as one candidate, plus its last 10 digits when it is longer (a country code may be absent elsewhere). */
function phoneRunCandidates(
  runStart: number,
  groups: readonly RegExpMatchArray[],
  last: RegExpMatchArray,
): Candidate[] {
  const end = runStart + (last.index ?? 0) + last[0].length;
  const digits = groups.map((g) => g[0]).join("");
  const out: Candidate[] = [{ kind: "phone", norm: digits, start: runStart, end }];
  if (digits.length <= PHONE_LOCAL_DIGITS) return out;
  // Also the last 10 digits, so a number written with a country code matches one stored without it
  // (and the reverse): start moves to the first of those digits in the original text.
  let skip = digits.length - PHONE_LOCAL_DIGITS;
  for (const g of groups) {
    if (skip < g[0].length) {
      out.push({
        kind: "phone",
        norm: digits.slice(-PHONE_LOCAL_DIGITS),
        start: runStart + (g.index ?? 0) + skip,
        end,
      });
      break;
    }
    skip -= g[0].length;
  }
  return out;
}

const digitCount = (groups: readonly RegExpMatchArray[]): number =>
  groups.reduce((n, g) => n + g[0].length, 0);

/**
 * Whether the run's last group is dropped before a shorter prefix is tried: the run has more than 15 digits,
 * or the group is 1-2 digits after a plain space ("415 555 0100 2 items" is a phone plus a quantity).
 */
function dropsLastGroup(run: string, groups: readonly RegExpMatchArray[], count: number): boolean {
  const last = groups.at(-1);
  const prev = groups.at(-2);
  if (last === undefined) return false;
  if (count > PHONE_MAX_DIGITS) return true;
  const sepBefore =
    prev === undefined ? "" : run.slice((prev.index ?? 0) + prev[0].length, last.index);
  return last[0].length <= 2 && sepBefore === " ";
}

/** The run's candidates (`phoneRunCandidates`) when it has at most 15 digits and no email overlaps it. */
function emitRun(
  out: Candidate[],
  runStart: number,
  groups: readonly RegExpMatchArray[],
  count: number,
  emails: readonly Span[],
): void {
  const last = groups.at(-1);
  if (last === undefined || count > PHONE_MAX_DIGITS) return;
  const found = phoneRunCandidates(runStart, groups, last);
  if (!overlaps(found[0] ?? { start: 0, end: 0 }, emails)) out.push(...found);
}

/**
 * Emits each run whole, then shorter prefixes ending at a group boundary, while `dropsLastGroup` holds.
 * Stated bound: a real number ending in a 1-2 digit group after a space is still emitted whole.
 */
function phoneCandidates(text: string, emails: readonly Span[]): Candidate[] {
  const out: Candidate[] = [];
  for (const m of text.matchAll(PHONE_RUN_RE)) {
    const groups = [...m[0].matchAll(/\d+/g)];
    let count = digitCount(groups);
    while (groups.length > 0 && count >= PHONE_MIN_DIGITS) {
      emitRun(out, m.index, groups, count, emails);
      if (!dropsLastGroup(m[0], groups, count)) break;
      count -= groups.pop()?.[0].length ?? 0;
    }
  }
  return out;
}

/** True when only spaces or tabs separate each word of the window from the next. */
function isSpaceChained(text: string, win: readonly Span[]): boolean {
  for (let j = 1; j < win.length; j++) {
    const prev = win[j - 1];
    const cur = win[j];
    if (prev === undefined || cur === undefined) return true;
    if (!/^[ \t]+$/.test(text.slice(prev.end, cur.start))) return false;
  }
  return true;
}

/** Every 2- and 3-word window over chains of capitalized words separated only by spaces or tabs. */
function nameCandidates(text: string, emails: readonly Span[]): Candidate[] {
  const words: Span[] = [];
  for (const m of text.matchAll(NAME_WORD_RE)) {
    const span = { start: m.index, end: m.index + m[0].length };
    if (!overlaps(span, emails)) words.push(span);
  }
  const out: Candidate[] = [];
  for (let i = 0; i < words.length; i++) {
    for (const size of [2, 3]) {
      const win = words.slice(i, i + size);
      if (win.length < size) break;
      const first = win[0];
      const last = win.at(-1);
      if (first === undefined || last === undefined || !isSpaceChained(text, win)) break;
      out.push({
        kind: "name",
        norm: nfcLower(text.slice(first.start, last.end)).replaceAll(/[ \t]+/g, " "),
        start: first.start,
        end: last.end,
      });
    }
  }
  return out;
}

/** Emails and phones always; names only as candidates (they match only fingerprints made from name fields). */
export function extractIdentifiers(text: string): Candidate[] {
  const emails = emailCandidates(text);
  return [...emails, ...phoneCandidates(text, emails), ...nameCandidates(text, emails)];
}

/** `s` without leading and trailing characters that are not letters, digits or marks. */
function stripEdgePunct(s: string): string {
  const chars = Array.from(s);
  let a = 0;
  let b = chars.length;
  while (a < b && !WORD_CHAR_RE.test(chars[a] ?? "")) a++;
  while (b > a && !WORD_CHAR_RE.test(chars[b - 1] ?? "")) b--;
  return chars.slice(a, b).join("");
}

interface NameWord extends Span {
  text: string;
}

/** The words of one name field, each trimmed of edge punctuation and indexed into the original value. */
function nameFieldWords(value: string): NameWord[] {
  const words: NameWord[] = [];
  for (const m of value.matchAll(/\S+/g)) {
    const lead = /^[^\p{L}\p{N}\p{M}]*/u.exec(m[0])?.[0].length ?? 0;
    const text = stripEdgePunct(m[0]);
    if (text === "") continue;
    words.push({ text, start: m.index + lead, end: m.index + lead + text.length });
  }
  return words;
}

/** Names from known name fields (2–3 words, any capitalization). */
export function extractNameFields(values: readonly string[]): Candidate[] {
  const out: Candidate[] = [];
  for (const value of values) {
    const words = nameFieldWords(value);
    const first = words[0];
    const last = words.at(-1);
    if (words.length < 2 || words.length > 3 || first === undefined || last === undefined) continue;
    out.push({
      kind: "name",
      norm: nfcLower(words.map((w) => w.text).join(" ")),
      start: first.start,
      end: last.end,
    });
  }
  return out;
}

/** Every run of 8 consecutive words (lower-cased, punctuation dropped); stops after `limit` runs when given. */
export function extractTextRuns(text: string, limit = Number.POSITIVE_INFINITY): Candidate[] {
  const out: Candidate[] = [];
  if (limit <= 0) return out;
  const win: RegExpMatchArray[] = [];
  for (const word of text.matchAll(WORD_RE)) {
    win.push(word);
    if (win.length > GUARD_TEXT_RUN_WORDS) win.shift();
    const first = win[0];
    if (win.length < GUARD_TEXT_RUN_WORDS || first === undefined) continue;
    const last = word;
    out.push({
      kind: "text",
      norm: nfcLower(win.map((w) => w[0]).join(" ")),
      start: first.index ?? 0,
      end: (last.index ?? 0) + last[0].length,
    });
    if (out.length >= limit) break;
  }
  return out;
}
