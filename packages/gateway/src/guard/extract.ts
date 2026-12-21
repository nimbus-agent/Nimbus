import { GUARD_TEXT_RUN_WORDS } from "./winnow.ts";

export type GuardKind = "email" | "phone" | "name" | "text";

/** One normalized identifier found in a string; `start`/`end` index the ORIGINAL input (used by masking). */
export interface Candidate {
  kind: GuardKind;
  norm: string;
  start: number;
  end: number;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// A run of digits and separators with an optional leading `+`, `(` or `(+` (so "(+1)415-555-0100" is sliced
// from its opening parenthesis, not from inside it).
// Digit groups joined by AT MOST ONE separator (a space, `.`, `-`, or a parenthesis with an optional neighbour).
const PHONE_RUN_RE = /(?:\(?\+|\()?\d+(?:(?:[ .-]?\(|\)[ .-]?|[ .-])\d+)*/g;
// Name word: combining marks allowed (NFD input); `-`, U+2011, U+2013 and `'`/U+2019 join word parts, but a
// trailing possessive `'s` does not: after the `s` must come a letter, or a joiner that is itself followed by
// a letter ("Smith's-Jones" joins, "Doe's-" and "Doe's" do not).
const NAME_WORD_RE =
  /\p{Lu}[\p{L}\p{M}]*(?:(?:['\u2019](?![sS](?![\p{L}\p{M}]|['\u2019\u2011\u2013-][\p{L}\p{M}]))|[-\u2011\u2013])[\p{L}\p{M}]+)*/gu;
const WORD_RE = /[\p{L}\p{N}\p{M}]+/gu;
const EDGE_PUNCT_RE = /^[^\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}]+$/gu;
const nfcLower = (s: string): string => s.toLowerCase().normalize("NFC");
const PHONE_MIN_DIGITS = 9;
const PHONE_MAX_DIGITS = 15;
const PHONE_LOCAL_DIGITS = 10;

interface Span {
  start: number;
  end: number;
}

function emailCandidates(text: string): Candidate[] {
  const out: Candidate[] = [];
  for (const m of text.matchAll(EMAIL_RE)) {
    out.push({
      kind: "email",
      norm: m[0].toLowerCase(),
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  return out;
}

const overlaps = (s: Span, spans: readonly Span[]): boolean =>
  spans.some((o) => s.start < o.end && o.start < s.end);

function phoneCandidates(text: string, emails: readonly Span[]): Candidate[] {
  const out: Candidate[] = [];
  for (const m of text.matchAll(PHONE_RUN_RE)) {
    const groups = [...m[0].matchAll(/\d+/g)];
    let count = groups.reduce((n, g) => n + g[0].length, 0);
    // Emit the whole run, then shorter prefixes ending at a group boundary: a trailing group is dropped when
    // the run has more than 15 digits, or when it is a 1-2 digit group after a plain space ("415 555 0100 2
    // items" is a phone plus a quantity). Stated bound: a real number ending in such a group is still
    // emitted whole.
    while (groups.length > 0 && count >= PHONE_MIN_DIGITS) {
      const last = groups[groups.length - 1];
      const prev = groups[groups.length - 2];
      if (last === undefined) break;
      if (count <= PHONE_MAX_DIGITS) {
        const start = m.index;
        const end = m.index + last.index + last[0].length;
        const span = { start, end };
        if (!overlaps(span, emails)) {
          const digits = groups.map((g) => g[0]).join("");
          out.push({ kind: "phone", norm: digits, ...span });
          if (digits.length > PHONE_LOCAL_DIGITS) {
            // Also the last 10 digits, so a number written with a country code matches one stored without it
            // (and the reverse): start moves to the first of those digits in the original text.
            let skip = digits.length - PHONE_LOCAL_DIGITS;
            for (const g of groups) {
              if (skip < g[0].length) {
                out.push({
                  kind: "phone",
                  norm: digits.slice(-PHONE_LOCAL_DIGITS),
                  start: m.index + g.index + skip,
                  end,
                });
                break;
              }
              skip -= g[0].length;
            }
          }
        }
      }
      const sepBefore =
        prev === undefined ? "" : m[0].slice(prev.index + prev[0].length, last.index);
      if (count > PHONE_MAX_DIGITS || (last[0].length <= 2 && sepBefore === " ")) {
        count -= last[0].length;
        groups.pop();
      } else break;
    }
  }
  return out;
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
      if (first === undefined || last === undefined) break;
      let chained = true;
      for (let j = 1; j < win.length; j++) {
        const prev = win[j - 1];
        const cur = win[j];
        if (prev === undefined || cur === undefined) break;
        if (!/^[ \t]+$/.test(text.slice(prev.end, cur.start))) chained = false;
      }
      if (!chained) break;
      const raw = text.slice(first.start, last.end);
      out.push({
        kind: "name",
        norm: nfcLower(raw).replaceAll(/[ \t]+/g, " "),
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

/** Names from known name fields (2–3 words, any capitalization). */
export function extractNameFields(values: readonly string[]): Candidate[] {
  const out: Candidate[] = [];
  for (const value of values) {
    const words: { text: string; start: number; end: number }[] = [];
    for (const m of value.matchAll(/\S+/g)) {
      const lead = m[0].match(/^[^\p{L}\p{N}\p{M}]*/u)?.[0].length ?? 0;
      const text = m[0].replaceAll(EDGE_PUNCT_RE, "");
      if (text === "") continue;
      words.push({ text, start: m.index + lead, end: m.index + lead + text.length });
    }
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
