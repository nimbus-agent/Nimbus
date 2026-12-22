/**
 * The commit check's in-memory bookkeeping (rulings R1, R4). Each check of a commit has its own gateway-minted
 * random `checkId`, so two overlapping checks of one repository cannot touch each other's matches; a check
 * not ended within `GUARD_CHECK_TTL_MS` is forgotten (an unknown or expired id fails closed). Per repository
 * key: the last check that ended blocked (what `guard.allowCommit` shows and approves) and the set the owner
 * approved. All in the gateway process only: a restart forgets them (fails closed). The allowance's expiry is
 * the `guard_allow` row.
 */

/** A check not ended (`guard.consumeAllow`) within 15 minutes of its first chunk is forgotten. */
export const GUARD_CHECK_TTL_MS = 900_000;

/** What a check found: its match keys (`kind:itemId`) and each record's service, by item id. Never a value. */
export interface GuardMatchSet {
  readonly keys: Set<string>;
  readonly records: Map<string, string>;
}

export interface GuardPendingCheck extends GuardMatchSet {
  readonly repoKey: string;
  readonly startedAt: number;
}

export interface GuardCommitState {
  /** The checks in progress, by `checkId`. */
  readonly pending: Map<string, GuardPendingCheck>;
  /** Per repository key: the last check `guard.consumeAllow` blocked, what the owner is asked to allow. */
  readonly blocked: Map<string, GuardMatchSet>;
  /** Per repository key: the match keys the owner approved; a commit passes only when all of its are here. */
  readonly approved: Map<string, Set<string>>;
}

export function newGuardCommitState(): GuardCommitState {
  return { pending: new Map(), blocked: new Map(), approved: new Map() };
}

/** `kind:itemId`: what the owner approves (which records, by kind), never a value. */
export const matchKey = (kind: string, itemId: string): string => `${kind}:${itemId}`;

/** True when every key of `commit` is in `approved`. */
export function isCoveredBy(commit: ReadonlySet<string>, approved: ReadonlySet<string>): boolean {
  for (const k of commit) if (!approved.has(k)) return false;
  return true;
}

/** Forgets every check started `GUARD_CHECK_TTL_MS` or more before `now`. */
export function sweepExpiredChecks(state: GuardCommitState, now: number): void {
  for (const [id, check] of state.pending) {
    if (now - check.startedAt >= GUARD_CHECK_TTL_MS) state.pending.delete(id);
  }
}
