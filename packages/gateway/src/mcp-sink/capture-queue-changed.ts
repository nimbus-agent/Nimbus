import type { CaptureGateDeps } from "./capture-gate/contract.ts";

/**
 * The owner-facing queue snapshot behind `approvals.changed`: how many action proposals wait and
 * when the earliest lapses (`null` when none wait). A count and a timestamp only — no
 * request-derived string can reach a connection through it, the rule `onActionProposed` follows.
 */
export interface ActionQueueSnapshot {
  readonly pending: number;
  readonly nextExpiresAt: number | null;
}

/**
 * Reports the queue after a change has COMMITTED. Read at a fresh `now()`, so a caller that awaited
 * since it took its own clock reading never reports a proposal that has already lapsed. A throw —
 * from the read or the hook — is swallowed: a missed event loses nothing, since `approvals.list`
 * stays the source of truth.
 */
export function reportActionQueueChanged(
  deps: Pick<CaptureGateDeps, "store" | "now" | "onActionQueueChanged">,
): void {
  if (deps.onActionQueueChanged === undefined) return;
  try {
    deps.onActionQueueChanged(deps.store.pendingActionsSnapshot(deps.now()));
  } catch {
    // swallowed: see above
  }
}
