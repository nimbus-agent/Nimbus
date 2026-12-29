import { randomUUID } from "node:crypto";

import { notifyApprovalPending } from "../../util/approval-pending.ts";
import { armQuestionEnd, pointlessToAsk } from "../../util/question-end.ts";

export type QuorumOutcome = "approved" | "denied" | "failed";
export interface QuorumResult {
  readonly outcome: QuorumOutcome;
  readonly approvers: readonly string[];
}
export interface QuorumRequestOpts {
  readonly approvers: number;
  readonly windowMs: number;
  /** Fires when the colleague who wants the tool hung up: the vote ends at once. */
  readonly gone?: AbortSignal | undefined;
}

interface Pending {
  readonly need: number;
  readonly approved: Set<string>;
  readonly resolve: (r: QuorumResult) => void;
  /** Calls off the end that is waiting for the votes. */
  readonly answered: () => void;
}

export type QuorumBroadcast = (requestId: string) => void;

/** Session-only N-of-M approval aggregator. I21: counts ONLY distinct peerIds; deny aborts. */
export class QuorumCoordinator {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly broadcast: QuorumBroadcast) {}

  collect(opts: QuorumRequestOpts): Promise<QuorumResult> {
    const end = { ms: opts.windowMs, gone: opts.gone };
    if (pointlessToAsk(end)) return Promise.resolve({ outcome: "failed", approvers: [] });
    const requestId = randomUUID();
    return new Promise<QuorumResult>((resolve) => {
      const approved = new Set<string>();
      const answered = armQuestionEnd(end, () => {
        this.pending.delete(requestId);
        resolve({ outcome: "failed", approvers: [...approved] });
      });
      this.pending.set(requestId, { need: opts.approvers, approved, resolve, answered });
      this.broadcast(requestId);
      // A quorum vote is requested of the people at THIS gateway's subscribers (owner UI / approver
      // poll, answered via `nimbus team approve|deny`) — raise the fixed-text consent hop.
      notifyApprovalPending({ source: "broker", method: "federation.quorumRequest" });
    });
  }

  /** Returns true if the response matched a live request. */
  respond(requestId: string, peerId: string, approved: boolean): boolean {
    const p = this.pending.get(requestId);
    if (p === undefined) return false;
    if (!approved) {
      p.answered();
      this.pending.delete(requestId);
      p.resolve({ outcome: "denied", approvers: [...p.approved] });
      return true;
    }
    p.approved.add(peerId); // Set dedupes — no double-count (I21).
    if (p.approved.size >= p.need) {
      p.answered();
      this.pending.delete(requestId);
      p.resolve({ outcome: "approved", approvers: [...p.approved] });
    }
    return true;
  }
}
