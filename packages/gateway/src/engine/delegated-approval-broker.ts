import { randomUUID } from "node:crypto";
import { notifyApprovalPending } from "../util/approval-pending.ts";
import { armQuestionEnd, pointlessToAsk } from "../util/question-end.ts";
import type { RemoteApprovalOutcome } from "./delegated-approval.ts";

interface Pending {
  readonly prompt: string;
  readonly resolve: (o: RemoteApprovalOutcome) => void;
  /** Calls off the end that is waiting for an answer. */
  readonly answered: () => void;
}

class DelegatedApprovalBroker {
  private channel: (requestId: string, prompt: string) => void = () => {};
  private readonly pending = new Map<string, Pending>();

  setBroadcast(fn: (requestId: string, prompt: string) => void): void {
    this.channel = fn;
  }

  /** The delegate's inbound approval queue: open requests awaiting a respond(). */
  listPending(): Array<{ requestId: string; prompt: string }> {
    return [...this.pending.entries()].map(([requestId, p]) => ({ requestId, prompt: p.prompt }));
  }

  /** `gone` fires when the owner's gateway, which routed the question here, hung up. */
  request(
    input: { prompt: string },
    timeoutMs: number,
    gone?: AbortSignal | undefined,
  ): Promise<RemoteApprovalOutcome> {
    const end = { ms: timeoutMs, gone };
    if (pointlessToAsk(end)) return Promise.resolve({ kind: "timeout" });
    const requestId = randomUUID();
    return new Promise<RemoteApprovalOutcome>((resolve) => {
      const answered = armQuestionEnd(end, () => {
        this.pending.delete(requestId);
        resolve({ kind: "timeout" });
      });
      this.pending.set(requestId, { prompt: input.prompt, resolve, answered });
      this.channel(requestId, input.prompt);
      // The person at THIS gateway is being asked (a delegate answering an owner's routed approval,
      // or the local owner on the ChatOps fallback leg) — raise the fixed-text consent hop. Never
      // the prompt: it names the action type and is request-derived text.
      notifyApprovalPending({ source: "broker", method: "federation.approvalRequest" });
    });
  }

  respond(requestId: string, peerId: string, approved: boolean): boolean {
    const p = this.pending.get(requestId);
    if (p === undefined) return false;
    p.answered();
    this.pending.delete(requestId);
    p.resolve({ kind: "answered", peerId, approved });
    return true;
  }
}

export const delegatedApprovalBroker = new DelegatedApprovalBroker();
