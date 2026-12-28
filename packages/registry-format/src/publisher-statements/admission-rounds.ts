/** Admits one publisher's new statements round by round: revocations first, then rotations. */

import { publisherKeyFingerprint } from "../fingerprint.ts";
import type { KeyRevokeStatement, KeyRotateStatement } from "../trust-statement.ts";
import {
  type PublisherState,
  type PublisherStatement,
  revokedIn,
  signingKey,
} from "./key-graph.ts";
import { MAX_ROTATIONS_PER_PUBLISHER, MAX_STATEMENTS_PER_PUBLISHER } from "./limits.ts";

/* ------------------------------------------------------------------------------------------------ */
/* Admission                                                                                         */
/* ------------------------------------------------------------------------------------------------ */

export interface Parsed {
  id: string;
  s: PublisherStatement;
}

export type Skip = (id: string | undefined, reason: string) => void;

/** Every key reachable from `bound` over `rotations`, revocations ignored. */
function reachOf(
  bound: ReadonlySet<string>,
  rotations: readonly KeyRotateStatement[],
): Set<string> {
  const reach = new Set(bound);
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of rotations) {
      if (reach.has(r.fromKey) && !reach.has(r.toKey)) {
        reach.add(r.toKey);
        grew = true;
      }
    }
  }
  return reach;
}

/** The index-wide and per-publisher room left for new statements. */
export interface Budget {
  total: number;
  /** This publisher's admitted publisher statements, index and new. */
  publisher: number;
  cap: number;
  where: string;
}

function hasRoom(budget: Budget, id: string, publisherId: string, skip: Skip): boolean {
  if (budget.total >= budget.cap) {
    skip(id, `${budget.where} is at its statement cap (${String(budget.cap)})`);
    return false;
  }
  if (budget.publisher >= MAX_STATEMENTS_PER_PUBLISHER) {
    skip(
      id,
      `publisher ${publisherId} is at its statement cap (${String(MAX_STATEMENTS_PER_PUBLISHER)})`,
    );
    return false;
  }
  return true;
}

function spend(budget: Budget): void {
  budget.total++;
  budget.publisher++;
}

/** Rotations among `pending` that fork: another candidate or an admitted rotation leaves the same key elsewhere. */
function forks(pending: readonly Parsed[], admitted: readonly KeyRotateStatement[]): Set<string> {
  const targets = new Map<string, Set<string>>();
  const add = (from: string, to: string): void => {
    const set = targets.get(from) ?? new Set<string>();
    set.add(to);
    targets.set(from, set);
  };
  for (const r of admitted) add(r.fromKey, r.toKey);
  for (const p of pending) if (p.s.kind === "key.rotate") add(p.s.fromKey, p.s.toKey);
  const out = new Set<string>();
  for (const p of pending) {
    if (p.s.kind === "key.rotate" && (targets.get(p.s.fromKey)?.size ?? 0) > 1) out.add(p.id);
  }
  return out;
}

/** One publisher's admission run: what is still pending, and the shared state it updates. */
interface Run {
  state: PublisherState;
  budget: Budget;
  skip: Skip;
  revocations: Map<string, Parsed>;
  rotations: Map<string, Parsed>;
  admitted: Parsed[];
}

/** A rotation's source is revoked here, itself or through a revoked ancestor (R3, R4). */
const fromRevoked = (run: Run, r: KeyRotateStatement): boolean =>
  revokedIn(run.state, publisherKeyFingerprint(r.fromKey));

/** Revocations of keys the bound keys reach over ADMITTED rotations; one per key. */
function admitRevocationRound(run: Run, reach: ReadonlySet<string>): boolean {
  let progressed = false;
  for (const [id, p] of run.revocations) {
    const r = p.s as KeyRevokeStatement;
    if (!reach.has(r.signerKey)) continue;
    run.revocations.delete(id);
    if (run.state.revokedFps.has(r.keyFingerprint)) {
      run.skip(id, `redundant: key ${r.keyFingerprint} is already revoked`);
      continue;
    }
    if (!hasRoom(run.budget, id, r.publisherId, run.skip)) continue;
    run.state.revokedFps.add(r.keyFingerprint);
    spend(run.budget);
    run.admitted.push(p);
    progressed = true;
  }
  return progressed;
}

/**
 * Rotations from a reached, unrevoked key to a key not reached yet (a loop is refused). `reach` is
 * this round's snapshot: a key reached in this round becomes a source only in the NEXT round, after
 * that round's revocations, so a rotation from a key revoked in the same batch is refused whatever
 * the statement ids (R3).
 */
function admitRotationRound(run: Run, reach: ReadonlySet<string>): boolean {
  let progressed = false;
  const reachedNow = new Set<string>();
  for (const [id, p] of run.rotations) {
    const r = p.s as KeyRotateStatement;
    if (!reach.has(r.fromKey) || fromRevoked(run, r)) continue;
    run.rotations.delete(id);
    if (reach.has(r.toKey) || reachedNow.has(r.toKey)) {
      run.skip(
        id,
        `key ${publisherKeyFingerprint(r.toKey)} is already reached: a loop or a repeat`,
      );
      continue;
    }
    if (run.state.rotations.length >= MAX_ROTATIONS_PER_PUBLISHER) {
      run.skip(
        id,
        `publisher ${r.publisherId} is at its rotation cap (${String(MAX_ROTATIONS_PER_PUBLISHER)})`,
      );
      continue;
    }
    if (!hasRoom(run.budget, id, r.publisherId, run.skip)) continue;
    run.state.rotations.push(r);
    reachedNow.add(r.toKey);
    spend(run.budget);
    run.admitted.push(p);
    progressed = true;
  }
  return progressed;
}

/** Why a statement left pending at the fixed point was not admitted. */
function leftoverReason(run: Run, p: Parsed, publisherId: string): string {
  if (p.s.kind === "key.rotate" && fromRevoked(run, p.s)) {
    return `from revoked key ${publisherKeyFingerprint(p.s.fromKey)}`;
  }
  return `signing key ${publisherKeyFingerprint(signingKey(p.s))} is not bound to publisher ${publisherId} in ${run.budget.where} (directly or through an admitted rotation)`;
}

/**
 * One publisher's candidates, to a joint fixed point. Each round first admits revocations of keys
 * the bound keys reach over ADMITTED rotations — so a refused rotation never lets its target's
 * revocation in — then rotations from reached, unrevoked keys. Revocations go first in every round,
 * so a rotation from a key revoked in the same batch is refused whatever the ids (R3).
 */
export function admitForPublisher(
  publisherId: string,
  mine: readonly Parsed[],
  state: PublisherState,
  budget: Budget,
  skip: Skip,
): Parsed[] {
  const pendingRotations = mine.filter((p) => p.s.kind === "key.rotate");
  const forked = forks(pendingRotations, state.rotations);
  for (const p of pendingRotations) {
    if (!forked.has(p.id)) continue;
    const from = publisherKeyFingerprint((p.s as KeyRotateStatement).fromKey);
    skip(p.id, `fork: key ${from} already rotates, or is asked to rotate, to a different key`);
  }
  const run: Run = {
    state,
    budget,
    skip,
    revocations: new Map(mine.filter((p) => p.s.kind === "key.revoke").map((p) => [p.id, p])),
    rotations: new Map(pendingRotations.filter((p) => !forked.has(p.id)).map((p) => [p.id, p])),
    admitted: [],
  };
  let progressed = true;
  while (progressed) {
    const reach = reachOf(state.bound, state.rotations);
    const revoked = admitRevocationRound(run, reach);
    const rotated = admitRotationRound(run, reach);
    progressed = revoked || rotated;
  }
  for (const p of [...run.revocations.values(), ...run.rotations.values()]) {
    skip(p.id, leftoverReason(run, p, publisherId));
  }
  return run.admitted;
}
