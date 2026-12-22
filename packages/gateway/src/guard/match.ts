import type { Database } from "bun:sqlite";
import { type Candidate, extractIdentifiers, extractTextRuns, type GuardKind } from "./extract.ts";
import type { GuardContext } from "./guard-context.ts";
import { guardHash } from "./guard-hash.ts";
import { isOwnSender } from "./own-domains.ts";

/** One candidate of the inspected text that matches a stored fingerprint of one item. Never the value. */
export interface GuardMatch {
  kind: GuardKind;
  itemId: string;
  service: string;
  start: number;
  end: number;
}

/** Hash parameters per lookup statement. */
export const GUARD_LOOKUP_CHUNK = 500;

/** A candidate with its fingerprint; `key` is `kind:hex(hash)`. */
export interface HashedCandidate extends Candidate {
  hash: Uint8Array;
  key: string;
}

/** One stored fingerprint row found by a lookup. */
export interface FingerprintHit {
  itemId: string;
  service: string;
}

export function hashCandidate(ctx: GuardContext, c: Candidate): HashedCandidate {
  const hash = guardHash(ctx.salt, c.kind, c.norm);
  return { ...c, hash, key: `${c.kind}:${Buffer.from(hash).toString("hex")}` };
}

/**
 * Email, phone and name candidates of `text`, minus the owner's own addresses (never customer data, so never
 * matched or masked).
 */
export function identifierCandidates(ctx: GuardContext, text: string): Candidate[] {
  return extractIdentifiers(text).filter(
    (c) => c.kind !== "email" || !isOwnSender(ctx.own, c.norm),
  );
}

/**
 * Looks the fingerprints up in `guard_fp` (joined to `item` for the service), one statement per
 * `GUARD_LOOKUP_CHUNK` distinct hashes. A text-run hash also in `guard_common` is not returned. Returns the
 * hits per candidate `key`.
 */
export function lookupFingerprints(
  db: Database,
  candidates: readonly HashedCandidate[],
): Map<string, FingerprintHit[]> {
  const byHex = new Map<string, Uint8Array>();
  const wanted = new Set<string>();
  for (const c of candidates) {
    byHex.set(c.key.slice(c.key.indexOf(":") + 1), c.hash);
    wanted.add(c.key);
  }
  const hashes = [...byHex.values()];
  const out = new Map<string, FingerprintHit[]>();
  for (let i = 0; i < hashes.length; i += GUARD_LOOKUP_CHUNK) {
    const chunk = hashes.slice(i, i + GUARD_LOOKUP_CHUNK);
    const marks = chunk.map(() => "?").join(",");
    const rows = db
      .query(
        `SELECT f.hash AS hash, f.kind AS kind, f.item_id AS item_id, COALESCE(i.service, '') AS service
         FROM guard_fp f LEFT JOIN item i ON i.id = f.item_id
         WHERE f.hash IN (${marks})
           AND NOT (f.kind = 'text' AND EXISTS (SELECT 1 FROM guard_common c WHERE c.hash = f.hash))`,
      )
      .all(...chunk) as { hash: Uint8Array; kind: string; item_id: string; service: string }[];
    for (const r of rows) {
      const key = `${r.kind}:${Buffer.from(r.hash).toString("hex")}`;
      if (!wanted.has(key)) continue;
      const list = out.get(key);
      const hit = { itemId: r.item_id, service: r.service };
      if (list === undefined) out.set(key, [hit]);
      else list.push(hit);
    }
  }
  return out;
}

/**
 * Matches `text` against the stored fingerprints: emails, phones and capitalized 2–3 word names, plus, unless
 * `opts.text` is false, EVERY 8-word run of the input (never winnowed, so a copy of 11 or more words always
 * shares a stored run). Text runs that are also common phrases (`guard_common`) are ignored. One match per
 * candidate and item, in input order.
 */
export function matchText(
  db: Database,
  ctx: GuardContext,
  text: string,
  opts: { text?: boolean } = {},
): GuardMatch[] {
  const candidates = identifierCandidates(ctx, text);
  if (opts.text !== false) candidates.push(...extractTextRuns(text));
  const hashed = candidates.map((c) => hashCandidate(ctx, c));
  const hits = lookupFingerprints(db, hashed);
  const out: GuardMatch[] = [];
  for (const c of hashed) {
    for (const h of hits.get(c.key) ?? []) {
      out.push({ kind: c.kind, itemId: h.itemId, service: h.service, start: c.start, end: c.end });
    }
  }
  return out.sort((a, b) => a.start - b.start || b.end - a.end);
}
