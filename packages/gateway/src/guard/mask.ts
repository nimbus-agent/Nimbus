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
 * is an id (`zendesk:123456789`, `/tickets/1234567890`), not a phone written for a person.
 */
function isInIdentifierToken(s: string, c: Candidate): boolean {
  // Walk back over the run's own digits and separators, so a `.`/`-` before it is judged by what precedes
  // it ("ticket-123456789" stops at the `t`) and a 10-digit suffix candidate by its whole run.
  let i = c.start;
  while (i > 0 && PHONE_TOKEN_CHAR.test(s.charAt(i - 1))) i--;
  if (i > 0 && ID_JOINER.test(s.charAt(i - 1))) return true;
  const after = s.charAt(c.end);
  if (after !== "" && ID_JOINER.test(after)) return true;
  return (after === "." || after === "-") && LETTER.test(s.charAt(c.end + 1));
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

/** Item ids with an unexpired reveal: one statement, run only when something matched. */
function revealedItems(db: Database, now: number): Set<string> {
  const rows = db.query("SELECT item_id FROM guard_reveal WHERE expires_at > ?").all(now) as {
    item_id: string;
  }[];
  return new Set(rows.map((r) => r.item_id));
}

/**
 * The JSON `value` serializes to (`mask-json.ts`: `toJSON` applied, class instances by their own enumerable
 * properties), as a plain copy for a connection that is not the owner's. In every string, object keys
 * included, each email, phone and name candidate that matches a customer fingerprint of an item without an
 * unexpired reveal is replaced with `<customer-email-N>` / `<customer-phone-N>` / `<customer-name-N>`. While
 * the guard is out of date (`guardIsOutOfDate`, owner decision 2026-12-22), every email, every phone not
 * joined to an identifier token (ruling T6-1) and every string that is wholly a 2–3 capitalized-word name is
 * replaced; names inside prose still only by fingerprint, and no reveal exempts anything (ruling T6-2). The
 * owner's own addresses are never replaced, nor are text runs. Keys that mask to the same stand-in are kept
 * apart as `<stand-in>#2`, `#3`. Read-only: one meta read (cached), one lookup per 500 distinct hashes, and at
 * most one reveal read.
 */
export function maskForAgent(
  db: Database,
  ctx: GuardContext,
  value: unknown,
  now: number,
): unknown {
  const strings = new Set<string>();
  const tree = toJsonTree(value, strings);
  const perString = new Map<string, HashedCandidate[]>();
  for (const s of strings) {
    const cands = identifierCandidates(ctx, s);
    if (cands.length > 0)
      perString.set(
        s,
        cands.map((c) => hashCandidate(ctx, c)),
      );
  }
  if (perString.size === 0) return replaceStrings(tree, new Map());

  const outOfDate = guardIsOutOfDate(db, ctx.salt);
  const forced = (c: Candidate, s: string): boolean => {
    if (!outOfDate) return false;
    if (c.kind === "phone") return !isInIdentifierToken(s, c);
    return c.kind === "email" || isWholeName(c, s);
  };
  const toLookUp: HashedCandidate[] = [];
  for (const [s, cands] of perString) {
    for (const c of cands) if (!forced(c, s)) toLookUp.push(c);
  }
  const hits =
    toLookUp.length === 0 ? new Map<string, FingerprintHit[]>() : lookupFingerprints(db, toLookUp);
  // Ruling T6-2: while out of date a reveal exempts nothing (a hit naming only the revealed item may also
  // belong to an item whose rows are not rebuilt yet).
  const revealed = outOfDate || hits.size === 0 ? new Set<string>() : revealedItems(db, now);
  // A value shared with any item that is not revealed stays hidden.
  const hidden = (c: HashedCandidate): boolean =>
    (hits.get(c.key) ?? []).some((h) => !revealed.has(h.itemId));

  const standIns = new StandIns();
  const masked = new Map<string, string>();
  // Walk order (insertion order of `strings`) numbers the stand-ins.
  for (const [s, cands] of perString) {
    const chosen = resolveOverlaps(cands.filter((c) => forced(c, s) || hidden(c)));
    if (chosen.length > 0) masked.set(s, replaceSpans(s, chosen, standIns));
  }
  return replaceStrings(tree, masked);
}
