export type GuardKind = "email" | "phone" | "name" | "text";

/** One normalized identifier found in a string; `start`/`end` index the ORIGINAL input (used by masking). */
export interface Candidate {
  kind: GuardKind;
  norm: string;
  start: number;
  end: number;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// A run of digits and separators with an optional leading `+` (or an opening parenthesis).
const PHONE_RUN_RE = /(?:\+|\()?\d[\d ().-]*/g;
const NAME_WORD_RE = /\p{Lu}\p{L}*(?:['\u2019-]\p{L}+)*/gu;
const WORD_RE = /[\p{L}\p{N}]+/gu;
const PHONE_MIN_DIGITS = 9;
const PHONE_MAX_DIGITS = 15;
const TEXT_RUN_WORDS = 8;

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
    const run = m[0].replace(/[ ().-]+$/, "");
    const digits = run.replaceAll(/\D/g, "");
    const span = { start: m.index, end: m.index + run.length };
    if (digits.length < PHONE_MIN_DIGITS || digits.length > PHONE_MAX_DIGITS) continue;
    if (overlaps(span, emails)) continue;
    out.push({ kind: "phone", norm: digits, ...span });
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
        norm: raw.toLowerCase().replaceAll(/[ \t]+/g, " "),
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
    const words = [...value.matchAll(/\S+/g)];
    const first = words[0];
    const last = words.at(-1);
    if (words.length < 2 || words.length > 3 || first === undefined || last === undefined) continue;
    out.push({
      kind: "name",
      norm: words.map((w) => w[0].toLowerCase()).join(" "),
      start: first.index,
      end: last.index + last[0].length,
    });
  }
  return out;
}

/** Every run of 8 consecutive words (lower-cased, punctuation dropped). */
export function extractTextRuns(text: string): Candidate[] {
  const words = [...text.matchAll(WORD_RE)];
  const out: Candidate[] = [];
  for (let i = 0; i + TEXT_RUN_WORDS <= words.length; i++) {
    const win = words.slice(i, i + TEXT_RUN_WORDS);
    const first = win[0];
    const last = win.at(-1);
    if (first === undefined || last === undefined) continue;
    out.push({
      kind: "text",
      norm: win.map((w) => w[0].toLowerCase()).join(" "),
      start: first.index,
      end: last.index + last[0].length,
    });
  }
  return out;
}
