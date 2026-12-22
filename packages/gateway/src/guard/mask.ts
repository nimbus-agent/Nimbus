import type { Database } from "bun:sqlite";
import type { Candidate } from "./extract.ts";
import type { GuardContext } from "./guard-context.ts";
import { guardIsOutOfDate } from "./guard-freshness.ts";
import { replaceStrings, toJsonTree } from "./mask-json.ts";
import {
  type FingerprintHit,
  type HashedCandidate,
  hashCandidate,
  identifierCandidates,
  lookupFingerprints,
} from "./match.ts";
import { formatStandIn, type StandInKind } from "./stand-in-format.ts";

export { STAND_IN_RE } from "./stand-in-format.ts";

/** Digits that join a number written with a country code to the same number written without one. */
const PHONE_LOCAL_DIGITS = 10;
/** A character that, joined to a digit run, makes it part of an identifier token (an id, a path, a key). */
const ID_JOINER = /[\p{L}:/_#=]/u;
const LETTER = /\p{L}/u;
/** Characters a phone run may contain between its digits (no spaces: those end a token). */
const PHONE_TOKEN_CHAR = /[\d.()+-]/;

/** True when the name candidate is the whole trimmed string (a name-field value, not a name inside prose). */
function isWholeName(c: Candidate, s: string): boolean {
  return c.start === s.length - s.trimStart().length && c.end === s.trimEnd().length;
}

/**
 * Ruling T6-1: a phone candidate whose digit run is joined to an identifier token: a letter, `:`, `/`, `_`,
 * `#` or `=` right before its run, or right after it (or `.`/`-` then a letter on either side). Such a run
 * is an id (`zendesk:123456789`, `/tickets/1234567890`), not a phone written for a person. An opening `(`
 * is a phone's own separator, so the character before it is a word boundary (`foo(5551234567)` is a phone).
 */
function isInIdentifierToken(s: string, c: Candidate): boolean {
  if (isJoinedBefore(s, c.start)) return true;
  const after = s.charAt(c.end);
  if (after !== "" && ID_JOINER.test(after)) return true;
  return (after === "." || after === "-") && LETTER.test(s.charAt(c.end + 1));
}

/**
 * Walks back over the run's own digits and separators, so a `.`/`-` before it is judged by what precedes it
 * ("ticket-123456789" stops at the `t`) and a 10-digit suffix candidate by its whole run; the walk stops at a
 * `(`, which nothing before it joins.
 */
function isJoinedBefore(s: string, start: number): boolean {
  if (s.charAt(start) === "(") return false;
  let i = start;
  while (i > 0) {
    const ch = s.charAt(i - 1);
    if (ch === "(") return false;
    if (!PHONE_TOKEN_CHAR.test(ch)) break;
    i--;
  }
  return i > 0 && ID_JOINER.test(s.charAt(i - 1));
}

/**
 * 2001-01-01 and 2101-01-01, UTC, in epoch milliseconds: the years a bare 13-digit number is read as a time.
 * A bare 10-digit epoch-seconds number is not (ruling F-4b): that range holds real US numbers such as
 * `2125550100`.
 */
const EPOCH_FIRST_MS = 978_307_200_000;
const EPOCH_END_MS = 4_133_980_800_000;
const NUMERIC_CHAR = /[\d.]/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const DECIMAL_RE = /^\d+\.\d+$/;
const BARE_DIGITS_RE = /^\d+$/;

/** The run of digits and dots around the candidate, without leading or trailing dots (a sentence's full stop). */
function numericToken(s: string, c: Candidate): string {
  let a = c.start;
  while (a > 0 && NUMERIC_CHAR.test(s.charAt(a - 1))) a--;
  let b = c.end;
  while (b < s.length && NUMERIC_CHAR.test(s.charAt(b))) b++;
  while (a < b && s.charAt(a) === ".") a++;
  while (b > a && s.charAt(b - 1) === ".") b--;
  return s.slice(a, b);
}

/**
 * Ruling F-4: a number a machine wrote, never forced to a stand-in while out of date (a fingerprint match
 * still masks it): a dotted IPv4 quad, a `digits.digits` decimal or Slack `ts`, or a bare 13-digit epoch
 * time in milliseconds in the years 2001 to 2100 (ruling F-4b: never a bare 10-digit one).
 */
function isMachineNumber(s: string, c: Candidate): boolean {
  const token = numericToken(s, c);
  if (IPV4_RE.test(token) || DECIMAL_RE.test(token)) return true;
  if (token.length !== 13 || !BARE_DIGITS_RE.test(token)) return false;
  const ms = Number(token);
  return ms >= EPOCH_FIRST_MS && ms < EPOCH_END_MS;
}

/**
 * How the strings being masked are read. `field` (the default): each string is a value, so one that is wholly a
 * name is a name field. `prose`: each string is free text (an HTTP `text/*` body), where a whole-string name
 * rule would turn a short phrase such as "Not Found" into a stand-in; names in it are masked by fingerprint only.
 */
export interface MaskOptions {
  readonly strings?: "field" | "prose";
  /**
   * True: while out of date nothing is replaced for being a candidate alone; only fingerprint matches are, as
   * when up to date (no reveal exempts them then). For a body whose numbers are a machine's samples (the HTTP
   * `/metrics` scrape), where a counter forced to a phone stand-in would break the format.
   */
  readonly fingerprintsOnly?: boolean;
}

/** While out of date: a phone not in an id or a machine number, every email, and a whole-string name field. */
function isForcedWhileOutOfDate(c: Candidate, s: string, prose: boolean): boolean {
  if (c.kind === "phone") return !isInIdentifierToken(s, c) && !isMachineNumber(s, c);
  return c.kind === "email" || (!prose && isWholeName(c, s));
}

/** The earliest start wins, then the longest span; nothing inside a replacement is replaced. */
function resolveOverlaps(cands: readonly Candidate[]): Candidate[] {
  const sorted = [...cands].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Candidate[] = [];
  let end = 0;
  for (const c of sorted) {
    if (c.start < end) continue;
    out.push(c);
    end = c.end;
  }
  return out;
}

/**
 * Hands out `<customer-KIND-N>`: per kind, the same normalized value always gets the same N. A phone is keyed
 * by all its digits; a bare 10-digit number shares the N of the first number ending in it (and a longer number
 * the N of a bare one), so two different numbers that only share their last 10 digits stay apart.
 */
class StandIns {
  private readonly seen = new Map<string, string>();
  /** Last 10 digits → the stand-in of the first number seen with them, and whether it had more digits. */
  private readonly localPhones = new Map<string, { standIn: string; long: boolean }>();
  private readonly next: Record<StandInKind, number> = { email: 1, phone: 1, name: 1 };

  for(kind: StandInKind, norm: string): string {
    const id = `${kind}:${norm}`;
    const known = this.seen.get(id) ?? (kind === "phone" ? this.joinedPhone(norm) : undefined);
    const made = known ?? formatStandIn(kind, this.next[kind]++);
    this.seen.set(id, made);
    if (kind === "phone" && norm.length >= PHONE_LOCAL_DIGITS) {
      const local = norm.slice(-PHONE_LOCAL_DIGITS);
      if (!this.localPhones.has(local)) {
        this.localPhones.set(local, { standIn: made, long: norm.length > PHONE_LOCAL_DIGITS });
      }
    }
    return made;
  }

  /** A bare 10-digit number joins any number ending in it; a longer number joins only a bare one. */
  private joinedPhone(digits: string): string | undefined {
    if (digits.length < PHONE_LOCAL_DIGITS) return undefined;
    const first = this.localPhones.get(digits.slice(-PHONE_LOCAL_DIGITS));
    if (first === undefined) return undefined;
    const bare = digits.length === PHONE_LOCAL_DIGITS;
    return bare || !first.long ? first.standIn : undefined;
  }
}

function replaceSpans(s: string, spans: readonly Candidate[], standIns: StandIns): string {
  let out = "";
  let at = 0;
  for (const c of spans) {
    if (c.kind === "text") continue;
    out += s.slice(at, c.start) + standIns.for(c.kind, c.norm);
    at = c.end;
  }
  return out + s.slice(at);
}

/**
 * Owner decision 2026-12-22 (b): the fingerprint keys (`kind:hex`) of the email, phone and name values of every
 * item with an unexpired reveal. Such a value is shown wherever it appears, other records included, until the
 * reveal ends. One statement, run only when something matched.
 */
function revealedKeys(db: Database, now: number): Set<string> {
  const rows = db
    .query(
      `SELECT f.kind AS kind, f.hash AS hash FROM guard_fp f
       JOIN guard_reveal r ON r.item_id = f.item_id
       WHERE r.expires_at > ? AND f.kind IN ('email', 'phone', 'name')`,
    )
    .all(now) as { kind: string; hash: Uint8Array }[];
  return new Set(rows.map((r) => `${r.kind}:${Buffer.from(r.hash).toString("hex")}`));
}

/** The hashed candidates of every string that has any, in the order of `strings`. */
function hashedCandidatesPerString(
  ctx: GuardContext,
  strings: Iterable<string>,
): Map<string, HashedCandidate[]> {
  const perString = new Map<string, HashedCandidate[]>();
  for (const s of strings) {
    const cands = identifierCandidates(ctx, s);
    if (cands.length > 0)
      perString.set(
        s,
        cands.map((c) => hashCandidate(ctx, c)),
      );
  }
  return perString;
}

/** The candidates that need a fingerprint lookup: every one that is not already forced. */
function candidatesToLookUp(
  perString: ReadonlyMap<string, HashedCandidate[]>,
  forced: (c: Candidate, s: string) => boolean,
): HashedCandidate[] {
  const toLookUp: HashedCandidate[] = [];
  for (const [s, cands] of perString) {
    for (const c of cands) if (!forced(c, s)) toLookUp.push(c);
  }
  return toLookUp;
}

/**
 * The JSON `value` serializes to (`mask-json.ts`: `toJSON` applied, class instances by their own enumerable
 * properties), as a plain copy for a connection that is not the owner's, with `maskStringsForAgent` applied to
 * every string and object key. Keys that mask to the same stand-in are kept apart as `<stand-in>#2`, `#3`.
 */
export function maskForAgent(
  db: Database,
  ctx: GuardContext,
  value: unknown,
  now: number,
  opts: MaskOptions = {},
): unknown {
  const strings = new Set<string>();
  const tree = toJsonTree(value, strings);
  const masked = maskStringsForAgent(db, ctx, strings, now, opts);
  // `tree` is already a fresh plain copy: with nothing masked it is returned as is.
  return masked.size === 0 ? tree : replaceStrings(tree, masked);
}

/**
 * The masked form of each of `strings` that changes (an unchanged string is absent). Each email, phone and
 * name candidate that matches a customer fingerprint is replaced with `<customer-email-N>` /
 * `<customer-phone-N>` / `<customer-name-N>`, unless an unexpired reveal of any item holds that same value
 * (owner decision 2026-12-22 (b)). While the guard is out of date (`guardIsOutOfDate`, owner decision
 * 2026-12-22), every email, every phone that is neither joined to an identifier token (ruling T6-1) nor a
 * machine number (ruling F-4), and every string that is wholly a 2–3 capitalized-word name is replaced (not
 * when `opts.strings` is `prose`; nothing at all when `opts.fingerprintsOnly`); names inside prose still only by
 * fingerprint, and no reveal exempts anything (ruling F-3). The owner's own
 * addresses are never replaced, nor are text runs. Stand-ins are numbered in the order of `strings`.
 * Read-only: one meta read (cached), one lookup per 500 distinct hashes, and at most one reveal read.
 */
export function maskStringsForAgent(
  db: Database,
  ctx: GuardContext,
  strings: Iterable<string>,
  now: number,
  opts: MaskOptions = {},
): Map<string, string> {
  const prose = opts.strings === "prose";
  const perString = hashedCandidatesPerString(ctx, strings);
  const masked = new Map<string, string>();
  if (perString.size === 0) return masked;

  const outOfDate = guardIsOutOfDate(db, ctx.salt);
  const forceOutOfDate = outOfDate && opts.fingerprintsOnly !== true;
  const forced = (c: Candidate, s: string): boolean =>
    forceOutOfDate && isForcedWhileOutOfDate(c, s, prose);
  const toLookUp = candidatesToLookUp(perString, forced);
  const hits =
    toLookUp.length === 0 ? new Map<string, FingerprintHit[]>() : lookupFingerprints(db, toLookUp);
  // Ruling F-3: while out of date a reveal exempts nothing (the revealed item's rows may not be rebuilt yet).
  const revealed = outOfDate || hits.size === 0 ? new Set<string>() : revealedKeys(db, now);
  const hidden = (c: HashedCandidate): boolean => hits.has(c.key) && !revealed.has(c.key);

  const standIns = new StandIns();
  // Walk order (insertion order of `strings`) numbers the stand-ins.
  for (const [s, cands] of perString) {
    const chosen = resolveOverlaps(cands.filter((c) => forced(c, s) || hidden(c)));
    if (chosen.length > 0) masked.set(s, replaceSpans(s, chosen, standIns));
  }
  return masked;
}
