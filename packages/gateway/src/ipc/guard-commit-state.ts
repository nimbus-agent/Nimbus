/**
 * The commit check's in-memory bookkeeping (rulings R1, R4). Each check of a commit has its own gateway-minted
 * random `checkId`, so two overlapping checks of one repository cannot touch each other's matches; a check
 * not ended within `GUARD_CHECK_TTL_MS` is forgotten, and so is the oldest when a repository has more than
 * `GUARD_MAX_PENDING_PER_REPO` (an unknown, expired or evicted id fails closed). Per repository
 * key: the last check that ended blocked (what `guard.allowCommit` shows and approves) and the set the owner
 * approved. All in the gateway process only: a restart forgets them (fails closed). The allowance's expiry is
 * the `guard_allow` row.
 */

/** A check not ended (`guard.consumeAllow`) within 15 minutes of its first chunk is forgotten. */
export const GUARD_CHECK_TTL_MS = 900_000;
/** At most this many checks of one repository are kept; starting another forgets the oldest (ruling R7). */
export const GUARD_MAX_PENDING_PER_REPO = 16;

/** What a check found: its match keys (`kind:itemId`) and each record's service, by item id. Never a value. */
export interface GuardMatchSet {
  readonly keys: Set<string>;
  readonly records: Map<string, string>;
}

export interface GuardPendingCheck extends GuardMatchSet {
  readonly repoKey: string;
  readonly startedAt: number;
  /**
   * Every match location (file, line, kind, record) the check has reported, so a line sent again in a later
   * chunk (a resent run, an overlapping piece) is counted once in the replies' `total`s.
   */
  readonly seen: Set<string>;
  /** I69: a chunk held a planted decoy, so no allowance lets this commit through. */
  honeytoken?: true;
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

/**
 * Keeps at most `GUARD_MAX_PENDING_PER_REPO` checks of `repoKey`, forgetting the oldest first (the map keeps
 * insertion order, which is start order); a forgotten check's id then fails closed.
 */
export function evictOverLimit(state: GuardCommitState, repoKey: string): void {
  const ids = [...state.pending].filter(([, c]) => c.repoKey === repoKey).map(([id]) => id);
  for (const id of ids.slice(0, Math.max(0, ids.length - GUARD_MAX_PENDING_PER_REPO))) {
    state.pending.delete(id);
  }
}
