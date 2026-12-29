import { randomUUID } from "node:crypto";
import { notifyApprovalPending } from "./approval-pending.ts";
import type { ApprovalVerdict } from "./owner-prompt-timeout.ts";

export type ConsentBroadcast = (method: string, params: unknown) => void;

/** The connection whose call raised a request: its id and the kind it declared. */
export interface ConsentOrigin {
  readonly clientId: string;
  readonly kind: string;
}

/** Sends a request to the connections that may answer it, chosen from its origin; false: it reached none. */
export type ConsentTargetedSend = (
  method: string,
  params: unknown,
  origin: ConsentOrigin | undefined,
) => boolean;

interface Pending {
  resolve: (verdict: ApprovalVerdict) => void;
  timer: ReturnType<typeof setTimeout>;
  origin: ConsentOrigin | undefined;
}

/**
 * Owner-approval round-trip shared by the gates that ask the owner outside an executor's consent
 * channel: a share (I27), a federated preflight (I24), running code (I33), a generated tool (I39,
 * I40). A request goes out under `requestMethod` through the send its wiring bound
 * ({@link ConsentBroker.setBroadcast}), which decides the connections it reaches; the owner answers via
 * the paired RPC → {@link ConsentBroker.respond}. A TTL safety-net resolves `false` (deny) if the owner
 * never answers — fail-closed.
 *
 * `TInput` is the per-gate request payload (sent alongside the generated `requestId`); subclasses bind
 * the concrete payload type + the request method name.
 */
export class ConsentBroker<TInput extends object> {
  private readonly pending = new Map<string, Pending>();
  private broadcast: ConsentBroadcast = () => {};
  private targetedSend: ConsentTargetedSend | undefined;

  constructor(private readonly requestMethod: string) {}

  /** The send {@link requestVerdict} uses: a broadcast, or only the kinds that may answer. */
  setBroadcast(fn: ConsentBroadcast): void {
    this.broadcast = fn;
  }

  /** The send {@link requestVerdictFrom} uses; unset, its requests are denied, never broadcast. */
  setTargetedSend(fn: ConsentTargetedSend): void {
    this.targetedSend = fn;
  }

  request(input: TInput, ttlMs: number): Promise<boolean> {
    return this.requestVerdict(input, ttlMs).then((v) => v === "approved");
  }

  /** Like {@link request}, but a TTL expiry is `no_answer`, not a denial (OR-P2-NOTTY). */
  requestVerdict(input: TInput, ttlMs: number): Promise<ApprovalVerdict> {
    return this.raise(input, ttlMs, undefined, (m, p) => {
      this.broadcast(m, p);
      return true;
    });
  }

  /** Like {@link request}, from the connection `origin` (undefined: no connection raised it). */
  requestFrom(input: TInput, ttlMs: number, origin: ConsentOrigin | undefined): Promise<boolean> {
    return this.requestVerdictFrom(input, ttlMs, origin).then((v) => v === "approved");
  }

  /**
   * Like {@link requestVerdict}, but the request remembers `origin`, is sent through the targeted
   * send (so a gate can reach only the connections that may answer), and can be answered with
   * {@link respondIf} and denied with {@link denyFrom}.
   */
  requestVerdictFrom(
    input: TInput,
    ttlMs: number,
    origin: ConsentOrigin | undefined,
  ): Promise<ApprovalVerdict> {
    const send = this.targetedSend;
    // Fail closed: a request nobody could see is denied at once, and never falls back to the broadcast.
    if (send === undefined) return Promise.resolve("denied");
    return this.raise(input, ttlMs, origin, (m, p) => send(m, p, origin));
  }

  private raise(
    input: TInput,
    ttlMs: number,
    origin: ConsentOrigin | undefined,
    send: (method: string, params: unknown) => boolean,
  ): Promise<ApprovalVerdict> {
    const requestId = randomUUID();
    return new Promise<ApprovalVerdict>((resolve) => {
      // NB: do NOT call `timer.unref()`. An awaited promise that settles from an `unref`'d timer
      // makes `bun test` spin forever on Windows (a known runtime trap). The gateway is long-lived
      // so the bounded TTL timer holding the loop is harmless, and `clear()` cancels timers on
      // shutdown — `respond()` clears the timer the instant the owner answers.
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve("no_answer");
      }, ttlMs);
      this.pending.set(requestId, { resolve, timer, origin });
      if (send(this.requestMethod, { requestId, ...input }) === false) {
        this.respond(requestId, false); // delivered to no one: no one can answer it
        return;
      }
      // The consent hop: a fixed-text OS toast whose only variable is a label derived from
      // `requestMethod`, never from `input`. A no-op until wiring sets a notifier; never throws.
      notifyApprovalPending({ source: "broker", method: this.requestMethod });
    });
  }

  /** Returns true if a pending request matched (and was resolved); false for unknown/expired/settled. */
  respond(requestId: string, approved: boolean): boolean {
    const entry = this.pending.get(requestId);
    if (entry === undefined) return false;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(approved ? "approved" : "denied");
    return true;
  }

  /**
   * Like {@link respond}, but only when `mayAnswer` accepts the request's origin. A refused answer
   * leaves the request pending and returns false, the same as an unknown id, so the caller learns
   * nothing about requests it may not answer.
   */
  respondIf(
    requestId: string,
    approved: boolean,
    mayAnswer: (origin: ConsentOrigin | undefined) => boolean,
  ): boolean {
    const entry = this.pending.get(requestId);
    if (entry === undefined || !mayAnswer(entry.origin)) return false;
    return this.respond(requestId, approved);
  }

  /** Deny every pending request raised by connection `clientId` (it went away); returns how many. */
  denyFrom(clientId: string): number {
    let denied = 0;
    for (const [id, entry] of this.pending) {
      if (entry.origin?.clientId !== clientId) continue;
      this.respond(id, false);
      denied++;
    }
    return denied;
  }

  pendingIds(): string[] {
    return [...this.pending.keys()];
  }

  /**
   * Cancel and drop every pending request, clearing each TTL timer. Callers that hold no live
   * promise (fire-and-forget `request()` whose result is ignored) need a way to release the timer,
   * which is ref'd (see `request`), so until it fires it keeps the event loop alive. Left pending,
   * it does not stop `bun test` from exiting (measured on Windows and Linux, Bun 1.3.14), but it
   * does keep the loop alive for every later test in the process, which can hide the Windows hang
   * `testing/hold-event-loop.ts` describes. Safe to call on shutdown and from test `afterEach`.
   */
  clear(): void {
    for (const { timer } of this.pending.values()) {
      clearTimeout(timer);
    }
    this.pending.clear();
  }
}
