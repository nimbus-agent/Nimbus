/**
 * A PEP 440 version parser and comparator (Phase 12 slice 7, ruling U5).
 *
 * Pure and linear-time: a single left-to-right scan with fixed-word lookahead,
 * no regular expressions. Numbers are kept as digit strings (leading zeros
 * stripped) so arbitrarily long components compare exactly without overflow.
 *
 * Accepted (case-insensitive): one optional leading `v`; epoch `N!`; release
 * `N(.N)*`; pre-release `a|b|rc` (spellings `alpha`, `beta`, `c`, `pre`,
 * `preview` normalised) with an optional `-`/`_`/`.` before the word and
 * before the number, an omitted number meaning 0; post-release
 * `post|rev|r` (same separators, omitted number 0) or the implicit `-N`;
 * dev-release `dev` (same separators, omitted number 0). A local `+…`
 * segment, surrounding whitespace, a number above Number.MAX_SAFE_INTEGER,
 * or anything else → null.
 *
 * Ordering is PEP 440's full sort key `(epoch, release, pre, post, dev)`:
 * a dev-only release sorts before its pre-releases, a missing pre after any
 * pre, a missing post before any post, a missing dev after any dev.
 */

export type Pep440PreRank = 0 | 1 | 2; // a, b, rc

export interface Pep440Version {
  readonly epoch: string;
  /** Release components as normalised digit strings, as written (not padded). */
  readonly release: readonly string[];
  readonly pre: { readonly rank: Pep440PreRank; readonly n: string } | null;
  readonly post: string | null;
  readonly dev: string | null;
}

/** Longest spelling first so `preview` wins over `pre`. */
const PRE_WORDS: ReadonlyArray<readonly [word: string, rank: Pep440PreRank]> = [
  ["preview", 2],
  ["alpha", 0],
  ["beta", 1],
  ["pre", 2],
  ["rc", 2],
  ["a", 0],
  ["b", 1],
  ["c", 2],
];
const POST_WORDS: readonly string[] = ["post", "rev", "r"];

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isSep(ch: string | undefined): boolean {
  return ch === "." || ch === "-" || ch === "_";
}

/** Strip leading zeros, keeping a single "0". */
function normaliseDigits(d: string): string {
  let k = 0;
  while (k < d.length - 1 && d[k] === "0") k++;
  return d.slice(k);
}

/** Numeric comparison of two normalised digit strings. */
export type Ordering = -1 | 0 | 1;

export function compareDigits(a: string, b: string): Ordering {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Number.MAX_SAFE_INTEGER as a digit string. */
export const MAX_SAFE_DIGITS = String(Number.MAX_SAFE_INTEGER);

class Scanner {
  i = 0;
  /** Set when any numeric component exceeds MAX_SAFE_INTEGER: the version is then unreadable. */
  unsafe = false;
  constructor(readonly s: string) {}

  digits(): string | null {
    const start = this.i;
    while (isDigit(this.s[this.i])) this.i++;
    if (this.i === start) return null;
    const d = normaliseDigits(this.s.slice(start, this.i));
    if (compareDigits(d, MAX_SAFE_DIGITS) > 0) this.unsafe = true;
    return d;
  }

  /** At position `k`, match one of `words`; returns [word, end] or null. */
  wordAt(k: number, words: readonly string[]): readonly [string, number] | null {
    for (const w of words) {
      if (this.s.startsWith(w, k)) return [w, k + w.length];
    }
    return null;
  }

  /**
   * An optional separator, then a word from `words`, then an optional
   * separator + number (omitted number = "0"). Advances only on a match.
   */
  labelled(words: readonly string[]): readonly [word: string, n: string] | null {
    let k = this.i;
    if (isSep(this.s[k])) k++;
    const hit = this.wordAt(k, words);
    if (hit === null) return null;
    const [word, end] = hit;
    this.i = end;
    // The separator before the numeral is allowed with or without one (`1.0a-` is `1.0a0`).
    if (isSep(this.s[this.i])) this.i++;
    return [word, this.digits() ?? "0"];
  }
}

export function parsePep440(raw: string): Pep440Version | null {
  const sc = new Scanner(raw.toLowerCase());
  if (sc.s.startsWith("v")) sc.i = 1;

  const lead = sc.digits();
  if (lead === null) return null;
  let epoch = "0";
  let first = lead;
  if (sc.s[sc.i] === "!") {
    sc.i++;
    const afterEpoch = sc.digits();
    if (afterEpoch === null) return null;
    epoch = lead;
    first = afterEpoch;
  }
  const release: string[] = [first];
  while (sc.s[sc.i] === "." && isDigit(sc.s[sc.i + 1])) {
    sc.i++;
    release.push(sc.digits() ?? "0");
  }

  let pre: Pep440Version["pre"] = null;
  const preHit = sc.labelled(PRE_WORDS.map(([w]) => w));
  if (preHit !== null) {
    const rank = PRE_WORDS.find(([w]) => w === preHit[0])?.[1] ?? 0;
    pre = { rank, n: preHit[1] };
  }

  let post: string | null = null;
  const postHit = sc.labelled(POST_WORDS);
  if (postHit !== null) {
    post = postHit[1];
  } else if (sc.s[sc.i] === "-" && isDigit(sc.s[sc.i + 1])) {
    sc.i++;
    post = sc.digits();
  }

  const devHit = sc.labelled(["dev"]);
  const dev = devHit === null ? null : devHit[1];

  if (sc.i !== sc.s.length || sc.unsafe) return null;
  return { epoch, release, pre, post, dev };
}

function compareRelease(a: readonly string[], b: readonly string[]): Ordering {
  const n = Math.max(a.length, b.length);
  for (let k = 0; k < n; k++) {
    const c = compareDigits(a[k] ?? "0", b[k] ?? "0");
    if (c !== 0) return c;
  }
  return 0;
}

/** -1: before every pre (dev-only release); 0: has a pre; 1: after every pre. */
function preTier(v: Pep440Version): Ordering {
  if (v.pre !== null) return 0;
  return v.post === null && v.dev !== null ? -1 : 1;
}

function comparePre(a: Pep440Version, b: Pep440Version): Ordering {
  const ta = preTier(a);
  const tb = preTier(b);
  if (ta !== tb) return ta < tb ? -1 : 1;
  if (a.pre === null || b.pre === null) return 0;
  if (a.pre.rank !== b.pre.rank) return a.pre.rank < b.pre.rank ? -1 : 1;
  return compareDigits(a.pre.n, b.pre.n);
}

/** `missing` is the side a null sorts to: -1 before every value, 1 after. */
function compareOptional(a: string | null, b: string | null, missing: -1 | 1): Ordering {
  if (a === null && b === null) return 0;
  if (a === null) return missing;
  if (b === null) return missing === -1 ? 1 : -1;
  return compareDigits(a, b);
}

export function comparePep440(a: Pep440Version, b: Pep440Version): Ordering {
  const epoch = compareDigits(a.epoch, b.epoch);
  if (epoch !== 0) return epoch;
  const release = compareRelease(a.release, b.release);
  if (release !== 0) return release;
  const pre = comparePre(a, b);
  if (pre !== 0) return pre;
  const post = compareOptional(a.post, b.post, -1);
  if (post !== 0) return post;
  return compareOptional(a.dev, b.dev, 1);
}
