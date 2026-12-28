// packages/gateway/src/computer-use/cu-unicast-broker.ts
// The computer-use approval round-trip (I35, owner ruling OR-MCU-2): a prompt goes to the ONE
// connection that made the request, and only a person's answer from that same connection approves.
//
// Deliberately not the shared `util/consent-broker.ts` `ConsentBroker`, which broadcasts to every
// connected client and accepts any answer: the two computer-use brokers extend THIS class, which has
// no broadcast arm at all, so a computer-use prompt cannot be broadcast by mistake.
import { randomUUID } from "node:crypto";

import { notifyApprovalPending } from "../util/approval-pending.ts";
import type { ApprovalVerdict } from "../util/owner-prompt-timeout.ts";

/** Writes one notification to one connection; `false` when that connection is not live. */
export type UnicastNotify = (clientId: string, method: string, params: unknown) => boolean;

/** Who answered a prompt: the server's own connection id and the client's declared source. */
export type CuAnswerFrom = {
  readonly clientId: string;
  /** As the client declared it; only the exact string `human` approves. */
  readonly answerSource: string | undefined;
};

interface Pending {
  readonly clientId: string;
  readonly resolve: (verdict: ApprovalVerdict) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class CuUnicastConsentBroker<TInput extends object> {
  private readonly pending = new Map<string, Pending>();
  private notify: UnicastNotify = () => false;

  constructor(private readonly requestMethod: string) {}

  setUnicast(fn: UnicastNotify): void {
    this.notify = fn;
  }

  /**
   * Ask the connection `clientId`, and only it. Resolves `false` at once when that connection is not
   * live (nobody else is asked instead), and `false` after `ttlMs` when nobody answers (fail closed).
   */
  requestFor(clientId: string, input: TInput, ttlMs: number): Promise<boolean> {
    return this.requestVerdictFor(clientId, input, ttlMs).then((v) => v === "approved");
  }

  /**
   * Like {@link requestFor}, but silence is `no_answer` rather than a denial (OR-P2-NOTTY): a TTL
   * expiry, or a connection that went away while it was asked ({@link onClientDisconnect}). A
   * connection that is not live when it should be asked is a plain denial: nobody was shown the
   * prompt, and nobody else is asked instead.
   */
  requestVerdictFor(clientId: string, input: TInput, ttlMs: number): Promise<ApprovalVerdict> {
    const requestId = randomUUID();
    return new Promise<ApprovalVerdict>((resolve) => {
      // NB: not `unref`'d, for the reason `util/consent-broker.ts` gives (a Windows `bun test` trap).
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve("no_answer");
      }, ttlMs);
      this.pending.set(requestId, { clientId, resolve, timer });
      const sent = this.notify(clientId, this.requestMethod, { requestId, ...input });
      if (!sent) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        resolve("denied");
        return;
      }
      notifyApprovalPending({ source: "broker", method: this.requestMethod });
    });
  }

  /**
   * An answer. It MATCHES only the connection the prompt was sent to: another connection's answer is
   * not even a denial and leaves the prompt open (`false` is returned). From the right connection it
   * settles the prompt, and approves only for `approved === true` with `answerSource === "human"`.
   */
  respondFrom(requestId: string, approved: boolean, from: CuAnswerFrom): boolean {
    const entry = this.pending.get(requestId);
    if (entry?.clientId !== from.clientId) return false;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(approved === true && from.answerSource === "human" ? "approved" : "denied");
    return true;
  }

  /** A connection went away: every prompt it was asked is `no_answer` now (nobody else is asked). The owner never said No, so it is not a denial (OR-P2-NOTTY, I4). */
  onClientDisconnect(clientId: string): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.clientId !== clientId) continue;
      this.pending.delete(requestId);
      clearTimeout(entry.timer);
      entry.resolve("no_answer");
    }
  }

  pendingIds(): string[] {
    return [...this.pending.keys()];
  }

  /** Cancel every pending request as a denial and drop it (shutdown, test `afterEach`). */
  clear(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve("denied");
    }
    this.pending.clear();
  }
}
