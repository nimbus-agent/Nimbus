/**
 * The commit check's in-memory bookkeeping (ruling R1): which match keys (`kind:itemId`) the commit being
 * checked has so far, which set was last blocked (what `guard.allowCommit` shows and approves), and which set
 * the owner approved. All per repository key, in the gateway process only: a restart forgets them, so a
 * check in progress must start again and an allowance approved before it lets nothing through (fails closed).
 * The allowance's expiry is the `guard_allow` row.
 */
export interface GuardCommitState {
  /** The match keys of the commit being checked, from its first `guard.checkStaged` chunk on. */
  readonly pending: Map<string, Set<string>>;
  /** The match keys of the last commit `guard.consumeAllow` blocked: what the owner is asked to allow. */
  readonly blocked: Map<string, Set<string>>;
  /** The match keys the owner approved; a commit passes only when every one of its keys is here. */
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
