import type { Database } from "bun:sqlite";
import type { Candidate } from "./extract.ts";
import type { GuardContext } from "./guard-context.ts";
import { guardIsOutOfDate } from "./guard-freshness.ts";
import {
  type FingerprintHit,
  type HashedCandidate,
  hashCandidate,
  identifierCandidates,
  lookupFingerprints,
} from "./match.ts";
import { formatStandIn, type StandInKind } from "./stand-in-format.ts";

export { STAND_IN_RE } from "./stand-in-format.ts";

/** Digits a phone is numbered by, so "+1 415 555 0100" and "415 555 0100" share one stand-in. */
const PHONE_KEY_DIGITS = 10;

/** Every distinct string of `value`: object keys and string values, at any depth. */
function collectStrings(value: unknown, out: Set<string>, seen: WeakSet<object>): void {
  if (typeof value === "string") {
    out.add(value);
    return;
  }
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const v of value) collectStrings(v, out, seen);
  } else if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      collectStrings(v, out, seen);
    }
  }
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** A copy of `value` with each string (and object key) replaced through `masked`; shared and cyclic references kept. */
function rebuild(
  value: unknown,
  masked: ReadonlyMap<string, string>,
  memo: WeakMap<object, unknown>,
): unknown {
  if (typeof value === "string") return masked.get(value) ?? value;
  if (value === null || typeof value !== "object") return value;
  const done = memo.get(value);
  if (done !== undefined) return done;
  if (Array.isArray(value)) {
    const arr: unknown[] = [];
    memo.set(value, arr);
    for (const v of value) arr.push(rebuild(v, masked, memo));
    return arr;
  }
  if (!isPlainObject(value)) return value;
  const obj: Record<string, unknown> = {};
  memo.set(value, obj);
  for (const [k, v] of Object.entries(value)) {
    obj[masked.get(k) ?? k] = rebuild(v, masked, memo);
  }
  return obj;
}

/** True when the name candidate is the whole trimmed string (a name-field value, not a name inside prose). */
function isWholeName(c: Candidate, s: string): boolean {
  return c.start === s.length - s.trimStart().length && c.end === s.trimEnd().length;
}

/** The value numbering uses: the normalized value, phones by their last 10 digits. */
function numberingKey(c: Candidate): string {
  return c.kind === "phone" ? c.norm.slice(-PHONE_KEY_DIGITS) : c.norm;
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

/** Hands out `<customer-KIND-N>`: per kind, the same value always gets the same N. */
class StandIns {
  private readonly seen = new Map<string, string>();
  private readonly next: Record<StandInKind, number> = { email: 1, phone: 1, name: 1 };

  for(kind: StandInKind, key: string): string {
    const id = `${kind}:${key}`;
    const known = this.seen.get(id);
    if (known !== undefined) return known;
    const made = formatStandIn(kind, this.next[kind]++);
    this.seen.set(id, made);
    return made;
  }
}

function replaceSpans(s: string, spans: readonly Candidate[], standIns: StandIns): string {
  let out = "";
  let at = 0;
  for (const c of spans) {
    if (c.kind === "text") continue;
    out += s.slice(at, c.start) + standIns.for(c.kind, numberingKey(c));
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
 * A deep copy of `value` for a connection that is not the owner's: in every string (object keys included),
 * each email, phone and name candidate that matches a customer fingerprint of an item without an unexpired
 * reveal is replaced with `<customer-email-N>` / `<customer-phone-N>` / `<customer-name-N>`. While the guard is
 * out of date (`guardIsOutOfDate`) every email and phone candidate is replaced, and every string that is wholly
 * a 2–3 capitalized-word name, reveals or not (owner decision 2026-12-22); names inside prose still only by
 * fingerprint. The owner's own addresses are never replaced. Text runs are never replaced. Read-only: one
 * meta read (cached), one lookup per 500 distinct hashes, and at most one reveal read.
 */
export function maskForAgent(
  db: Database,
  ctx: GuardContext,
  value: unknown,
  now: number,
): unknown {
  const strings = new Set<string>();
  collectStrings(value, strings, new WeakSet());
  const perString = new Map<string, HashedCandidate[]>();
  for (const s of strings) {
    const cands = identifierCandidates(ctx, s);
    if (cands.length > 0)
      perString.set(
        s,
        cands.map((c) => hashCandidate(ctx, c)),
      );
  }
  if (perString.size === 0) return rebuild(value, new Map(), new WeakMap());

  const outOfDate = guardIsOutOfDate(db, ctx.salt);
  const forced = (c: Candidate, s: string): boolean =>
    outOfDate && (c.kind !== "name" || isWholeName(c, s));
  const toLookUp: HashedCandidate[] = [];
  for (const [s, cands] of perString) {
    for (const c of cands) if (!forced(c, s)) toLookUp.push(c);
  }
  const hits =
    toLookUp.length === 0 ? new Map<string, FingerprintHit[]>() : lookupFingerprints(db, toLookUp);
  const revealed = hits.size === 0 ? new Set<string>() : revealedItems(db, now);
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
  return rebuild(value, masked, new WeakMap());
}
