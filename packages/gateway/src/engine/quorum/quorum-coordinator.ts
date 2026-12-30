import { randomUUID } from "node:crypto";

import { notifyApprovalPending } from "../../util/approval-pending.ts";
import type { ConsentBroadcast, WaitingRequest } from "../../util/consent-broker.ts";
import { armQuestionEnd, pointlessToAsk, type QuestionEnd } from "../../util/question-end.ts";

export type QuorumOutcome = "approved" | "denied" | "failed";
export interface QuorumResult {
  readonly outcome: QuorumOutcome;
  readonly approvers: readonly string[];
}

/** What a vote is about. Whoever can vote is shown all of it. */
export interface QuorumVote {
  /** The colleague who wants to run the tool. */
  readonly peerId: string;
  /** The team credential it would run with. */
  readonly entry: string;
  readonly toolId: string;
  /** The colleague's own words. */
  readonly purpose: string;
  /** Everything that goes into the tool, as text to read. */
  readonly inputs: string;
  /** How many different people must say yes. */
  readonly approversNeeded: number;
}

interface Pending {
  readonly request: WaitingRequest;
  readonly need: number;
  readonly approved: Set<string>;
  readonly resolve: (r: QuorumResult) => void;
  /** Calls off the end that is waiting for the votes. */
  readonly answered: () => void;
}

/** Session-only N-of-M approval aggregator. I21: counts ONLY distinct peerIds; deny aborts. */
export class QuorumCoordinator {
  private readonly pending = new Map<string, Pending>();
  private broadcast: ConsentBroadcast = () => {};

  /** The send a vote goes out through: its wiring decides which connections see it. */
  setBroadcast(fn: ConsentBroadcast): void {
    this.broadcast = fn;
  }

  /** Asks for the votes until `end`: when its time is over or the colleague who asked hung up. */
  collect(vote: QuorumVote, end: QuestionEnd): Promise<QuorumResult> {
    if (pointlessToAsk(end)) return Promise.resolve({ outcome: "failed", approvers: [] });
    const requestId = randomUUID();
    const request = {
      method: "federation.quorumRequest",
      params: { ...vote, requestId, expiresAtMs: Date.now() + end.ms },
    };
    return new Promise<QuorumResult>((resolve) => {
      const approved = new Set<string>();
      const answered = armQuestionEnd(end, () => {
        this.pending.delete(requestId);
        resolve({ outcome: "failed", approvers: [...approved] });
      });
      const need = vote.approversNeeded;
      this.pending.set(requestId, { request, need, approved, resolve, answered });
      this.broadcast(request.method, request.params);
      // The person at THIS gateway is asked for a vote (`nimbus team listen`): the fixed-text hop.
      notifyApprovalPending({ source: "broker", method: "federation.quorumRequest" });
    });
  }

  pendingIds(): string[] {
    return [...this.pending.keys()];
  }

  /** The votes still open, for a client that connects after they were sent. */
  pendingRequests(): WaitingRequest[] {
    return [...this.pending.values()].map((p) => p.request);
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
