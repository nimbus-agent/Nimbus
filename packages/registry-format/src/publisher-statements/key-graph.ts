/** The keys a publisher's published statements bind: which are current and which are revoked. */

import { codeUnitCompare } from "../code-unit-compare.ts";
import { publisherKeyFingerprint } from "../fingerprint.ts";
import type { RegistryIndex } from "../index-format.ts";
import { ancestorsOf, type RotationEdge, successorsOf } from "../rotation-graph.ts";
import { readStatementList } from "../trust-feed.ts";
import {
  type KeyRevokeStatement,
  type KeyRotateStatement,
  verifyTrustStatement,
} from "../trust-statement.ts";

/** The parts of an index this module reads; a signed or an unsigned index both qualify. */
export type StatementIndex = Pick<RegistryIndex, "extensions" | "statements">;

export type PublisherStatement = KeyRotateStatement | KeyRevokeStatement;

/** The publisher-signed rotations and revocations an index carries, by publisher id. */
export function indexedPublisherStatements(index: StatementIndex): PublisherStatement[] {
  return readStatementList(index.statements).statements.filter(
    (s): s is PublisherStatement =>
      (s.kind === "key.rotate" || s.kind === "key.revoke") &&
      verifyTrustStatement(s, {}) === "publisher",
  );
}

export function boundKeys(index: StatementIndex, publisherId: string): Set<string> {
  const out = new Set<string>();
  for (const e of Object.values(index.extensions)) {
    if (e.publisher.id === publisherId) out.add(e.publisher.key);
  }
  return out;
}

const rotationsOf = (list: readonly PublisherStatement[]): KeyRotateStatement[] =>
  list.filter((s): s is KeyRotateStatement => s.kind === "key.rotate");

const edgesOf = (rotations: readonly KeyRotateStatement[]): RotationEdge[] =>
  rotations.map((r) => ({
    from: publisherKeyFingerprint(r.fromKey),
    to: publisherKeyFingerprint(r.toKey),
  }));

/** The key whose holder signed `s` — the authority it carries. */
export const signingKey = (s: PublisherStatement): string =>
  s.kind === "key.rotate" ? s.fromKey : s.signerKey;

/** One publisher's state over the index's statements. */
export interface PublisherState {
  bound: Set<string>;
  rotations: KeyRotateStatement[];
  revokedFps: Set<string>;
}

export function stateOf(
  index: StatementIndex,
  publisherId: string,
  list = indexedPublisherStatements(index),
  bound = boundKeys(index, publisherId),
): PublisherState {
  const mine = list.filter((s) => s.publisherId === publisherId);
  return {
    bound: new Set(bound),
    rotations: rotationsOf(mine),
    revokedFps: new Set(
      mine
        .filter((s): s is KeyRevokeStatement => s.kind === "key.revoke")
        .map((s) => s.keyFingerprint),
    ),
  };
}

export function revokedIn(state: PublisherState, fp: string): boolean {
  if (state.revokedFps.has(fp)) return true;
  for (const a of ancestorsOf(edgesOf(state.rotations), fp)) {
    if (state.revokedFps.has(a)) return true;
  }
  return false;
}

function currentOf(state: PublisherState): Set<string> {
  const keyByFp = new Map<string, string>();
  for (const k of state.bound) keyByFp.set(publisherKeyFingerprint(k), k);
  for (const r of state.rotations) {
    keyByFp.set(publisherKeyFingerprint(r.fromKey), r.fromKey);
    keyByFp.set(publisherKeyFingerprint(r.toKey), r.toKey);
  }
  const edges = edgesOf(state.rotations);
  const usable = (fp: string): boolean => !state.revokedFps.has(fp);
  // A key that rotated away is superseded for good: revoking its successor never revives it.
  const rotatedAway = new Set(edges.map((e) => e.from));
  const current = new Set<string>();
  for (const k of state.bound) {
    const fp = publisherKeyFingerprint(k);
    if (!usable(fp)) continue;
    const { reachable } = successorsOf(edges, fp, usable);
    for (const n of [fp, ...reachable]) {
      if (!rotatedAway.has(n)) current.add(keyByFp.get(n) as string);
    }
  }
  return current;
}

/** The keys (base64) publisher `publisherId` may publish with next: the terminals of its chains. */
export function currentPublisherKeys(index: StatementIndex, publisherId: string): Set<string> {
  return currentOf(stateOf(index, publisherId));
}

/** True when `key` is revoked in the index, itself or through a revoked ancestor (R4). */
export function isPublisherKeyRevoked(
  index: StatementIndex,
  publisherId: string,
  key: string,
): boolean {
  return revokedIn(stateOf(index, publisherId), publisherKeyFingerprint(key));
}

export type PublisherKeyStanding =
  | { ok: true }
  | { ok: false; reason: "revoked" | "superseded" | "fork" | "unrelated"; current: string[] };

/**
 * May `publisherId` publish with `key` in this index? A new publisher (no bound key) may, unless the
 * key is revoked. Otherwise the key must be the publisher's ONE current key and not revoked.
 */
export function publisherKeyStanding(
  index: StatementIndex,
  publisherId: string,
  key: string,
): PublisherKeyStanding {
  const state = stateOf(index, publisherId);
  const current = [...currentOf(state)].sort(codeUnitCompare);
  const refuse = (
    reason: "revoked" | "superseded" | "fork" | "unrelated",
  ): PublisherKeyStanding => ({
    ok: false,
    reason,
    current,
  });
  if (revokedIn(state, publisherKeyFingerprint(key))) return refuse("revoked");
  if (state.bound.size === 0) return { ok: true };
  if (current.length === 1 && current[0] === key) return { ok: true };
  if (current.length > 1) return refuse("fork");
  const known = new Set([...state.bound, ...state.rotations.map((r) => r.fromKey)]);
  if (known.has(key)) return refuse("superseded");
  // No current key although a bound key is live: its rotations loop back on themselves.
  const looped =
    current.length === 0 &&
    [...state.bound].some((k) => !state.revokedFps.has(publisherKeyFingerprint(k)));
  return refuse(looped ? "fork" : "unrelated");
}
