import { askStreamIdFor } from "../engine/agent-request-context.ts";
import type { AnswerSource } from "../engine/types.ts";
import { REPORTED_ANSWER_SOURCES } from "../engine/types.ts";
import { notifyApprovalPending } from "../util/approval-pending.ts";
import { NO_ANSWER_REASON, OWNER_PROMPT_TIMEOUT_MS } from "../util/owner-prompt-timeout.ts";
import { emitGatewayEvent } from "./gateway-events.ts";
import type { JsonRpcNotification } from "./jsonrpc.ts";

export class ConsentDisconnectedError extends Error {
  readonly code = "CONSENT_CLIENT_DISCONNECTED" as const;
  readonly hitlAuditReason: string;
  override readonly name = "ConsentDisconnectedError";
  constructor(message = "client disconnected", hitlAuditReason: string = "client disconnected") {
    super(message);
    this.hitlAuditReason = hitlAuditReason;
  }
}

/** The message of the refusal a prompt nobody answered ends in (the executor's `reason`). */
export const CONSENT_TIMED_OUT_MESSAGE = "the approval prompt timed out";

export interface ConsentCoordinator {
  requestConsent(
    clientId: string,
    params: {
      requestId: string;
      prompt: string;
      details?: unknown;
      actionType?: string | undefined;
    },
  ): Promise<{ approved: boolean; answerSource: AnswerSource }>;
  /**
   * Phase 9.7 D0a: a consent request that also asks the owner to TYPE `confirmText`. Resolves
   * with the owner's answer and the text they typed; the coordinator never compares them
   * (`engine/executor.ts` does, static D41).
   */
  requestConfirmedConsent(
    clientId: string,
    params: {
      requestId: string;
      prompt: string;
      details?: unknown;
      actionType?: string | undefined;
      confirmText: string;
    },
  ): Promise<{ approved: boolean; typed: string; answerSource: AnswerSource }>;
  rejectAllPending(message: string, hitlAuditReason: string): void;
  pendingCount(): number;
}

/**
 * A consent channel on which only a person can approve. An approval whose `answerSource` is not
 * `human` (`auto` is `--yes`, `script`, `unknown`, `delegate`, `remote`, `none`) becomes a decline
 * BEFORE the executor records it, on both the plain and the typed-confirmation request, and
 * `onNonHuman` is told so the owner's reply can say why.
 */
export function humanOnlyConsent(
  inner: ConsentCoordinator,
  onNonHuman: () => void,
): ConsentCoordinator {
  return {
    async requestConsent(clientId, params) {
      const answer = await inner.requestConsent(clientId, params);
      if (answer.approved && answer.answerSource !== "human") {
        onNonHuman();
        return { approved: false, answerSource: answer.answerSource };
      }
      return answer;
    },
    async requestConfirmedConsent(clientId, params) {
      const answer = await inner.requestConfirmedConsent(clientId, params);
      if (answer.approved && answer.answerSource !== "human") {
        onNonHuman();
        return { approved: false, typed: "", answerSource: answer.answerSource };
      }
      return answer;
    },
    rejectAllPending: (message, reason) => inner.rejectAllPending(message, reason),
    pendingCount: () => inner.pendingCount(),
  };
}

/**
 * A consent channel that tells `onAsk` each time a prompt is put to the owner, before it is asked, and
 * changes nothing else. Phase 12 slice 5: `security.triage` reports a write that ended without a prompt
 * (a before-state guard refused it) as refused, not as declined.
 */
export function observeAsks(inner: ConsentCoordinator, onAsk: () => void): ConsentCoordinator {
  return {
    requestConsent(clientId, params) {
      onAsk();
      return inner.requestConsent(clientId, params);
    },
    requestConfirmedConsent(clientId, params) {
      onAsk();
      return inner.requestConfirmedConsent(clientId, params);
    },
    rejectAllPending: (message, reason) => inner.rejectAllPending(message, reason),
    pendingCount: () => inner.pendingCount(),
  };
}

/** The fixed reason when the post-answer re-check itself failed (it echoes nothing from the failure). */
export const RECHECK_FAILED_REASON = "the write could not be re-checked after your answer";

/**
 * AD3a-2a (plan D-5, review R-1): a consent channel that re-checks an owner-approved agent write
 * AFTER the owner answered and BEFORE the executor records the answer. An approval whose re-check
 * returns a reason (or throws: fail closed) becomes a decline on both the plain and the typed
 * request, and `onVeto` is told why. This is as late as the dispatcher's own check: the executor
 * runs no `await` between this wrapper's return and `connectors.dispatch`, so a veto audits
 * `rejected`, ledgers `blocked` and dispatches nothing (and a bound write's change set is
 * discarded by the executor's own decline path). A declined answer never runs the re-check. Lives
 * here because static D41(a) confines the typed-answer method's name to this file and the executor.
 */
export function vetoingConsent(
  inner: ConsentCoordinator,
  recheck: () => Promise<string | undefined>,
  onVeto: (reason: string) => void,
): ConsentCoordinator {
  const vetoReason = async (): Promise<string | undefined> => {
    try {
      return await recheck();
    } catch {
      return RECHECK_FAILED_REASON;
    }
  };
  return {
    async requestConsent(clientId, params) {
      const answer = await inner.requestConsent(clientId, params);
      if (!answer.approved) return answer;
      const reason = await vetoReason();
      if (reason === undefined) return answer;
      onVeto(reason);
      return { approved: false, answerSource: answer.answerSource };
    },
    async requestConfirmedConsent(clientId, params) {
      const answer = await inner.requestConfirmedConsent(clientId, params);
      if (!answer.approved) return answer;
      const reason = await vetoReason();
      if (reason === undefined) return answer;
      onVeto(reason);
      return { approved: false, typed: "", answerSource: answer.answerSource };
    },
    rejectAllPending: (message, reason) => inner.rejectAllPending(message, reason),
    pendingCount: () => inner.pendingCount(),
  };
}

/** Why nobody was asked: the connection's kind may not approve (`CONSENT_ANSWER_BY_KIND`, I63). */
export const MAY_NOT_APPROVE_REASON = "this connection may not approve";

/** The longest `typed` answer `consent.respond` accepts; a confirm text is at most 200 characters. */
export const CONSENT_TYPED_MAX_LENGTH = 512;

/** What a pending request resolves with: the decision, the typed text and who answered (SA1). */
type ConsentAnswer = { approved: boolean; typed: string; answerSource: AnswerSource };

type PendingConsent = {
  readonly resolve: (answer: ConsentAnswer) => void;
  readonly reject: (err: Error) => void;
  readonly clientId: string;
  /** The TTL timer ({@link OWNER_PROMPT_TIMEOUT_MS}); cleared the instant the request settles. */
  readonly timer: ReturnType<typeof setTimeout>;
  /** True for a type-to-confirm request: a missing `typed` then resolves as the empty string. */
  readonly confirm: boolean;
};

function isReportedAnswerSource(v: unknown): v is (typeof REPORTED_ANSWER_SOURCES)[number] {
  return typeof v === "string" && (REPORTED_ANSWER_SOURCES as readonly string[]).includes(v);
}

export type ConsentSessionWriter = (notification: JsonRpcNotification) => void;

export class ConsentCoordinatorImpl implements ConsentCoordinator {
  private readonly pending = new Map<string, PendingConsent>();

  constructor(
    private readonly getWriter: (clientId: string) => ConsentSessionWriter | undefined,
    /** Test seam; production always uses the one fixed owner-prompt bound. */
    private readonly promptTimeoutMs: number = OWNER_PROMPT_TIMEOUT_MS,
    /** Whether the connection may answer, by its kind. Asked before a question goes out and at the answer. */
    private readonly mayAnswer: (clientId: string) => boolean = () => true,
  ) {}

  requestConsent(
    clientId: string,
    params: {
      requestId: string;
      prompt: string;
      details?: unknown;
      actionType?: string | undefined;
    },
  ): Promise<{ approved: boolean; answerSource: AnswerSource }> {
    return this.open(clientId, params, undefined, (answer) => ({
      approved: answer.approved,
      answerSource: answer.answerSource,
    }));
  }

  requestConfirmedConsent(
    clientId: string,
    params: {
      requestId: string;
      prompt: string;
      details?: unknown;
      actionType?: string | undefined;
      confirmText: string;
    },
  ): Promise<{ approved: boolean; typed: string; answerSource: AnswerSource }> {
    return this.open(clientId, params, params.confirmText, (answer) => answer);
  }

  // One promise per request (no derived `.then` chain): a derived promise rejects a tick later, and
  // a caller that awaits several pending requests in turn would see an unhandled rejection.
  private open<T>(
    clientId: string,
    params: {
      requestId: string;
      prompt: string;
      details?: unknown;
      actionType?: string | undefined;
    },
    confirmText: string | undefined,
    toResult: (answer: ConsentAnswer) => T,
  ): Promise<T> {
    const request = new Promise<T>((resolveResult, reject) => {
      const resolve = (answer: ConsentAnswer): void => {
        resolveResult(toResult(answer));
      };
      const write = this.getWriter(clientId);
      if (write === undefined) {
        reject(new ConsentDisconnectedError("No active IPC session for client"));
        return;
      }
      if (!this.mayAnswer(clientId)) {
        reject(new ConsentDisconnectedError(MAY_NOT_APPROVE_REASON, MAY_NOT_APPROVE_REASON));
        return;
      }
      const { requestId, prompt, details, actionType } = params;
      // NB: not `unref`'d, for the reason `util/consent-broker.ts` gives (a Windows `bun test` trap).
      // Silence is a refusal that is recorded as "no answer", never as the owner's No (OR-P2-NOTTY):
      // the executor's disconnect arm audits `hitlRejectReason` and no `answerSource`.
      const timer = setTimeout(() => {
        if (this.pending.delete(requestId)) {
          reject(new ConsentDisconnectedError(CONSENT_TIMED_OUT_MESSAGE, NO_ANSWER_REASON));
          emitGatewayEvent("hitl.resolved", { requestId, approved: false, reason: "no answer" });
        }
      }, this.promptTimeoutMs);
      this.pending.set(requestId, {
        resolve,
        reject,
        clientId,
        timer,
        confirm: confirmText !== undefined,
      });
      const streamId = askStreamIdFor(clientId);
      const notif: JsonRpcNotification = {
        jsonrpc: "2.0",
        method: "consent.request",
        // `actionType` rides the unicast so a client can key its rendering on the real type instead
        // of parsing it out of `prompt`. Additive: absent when the executor did not name one, and
        // clients ignore fields they do not know. It is already broadcast in `hitl.requested`.
        params: {
          requestId,
          prompt,
          ...(details === undefined ? {} : { details }),
          ...(actionType === undefined ? {} : { actionType }),
          // The text the owner must type, on a type-to-confirm request only. NOT in the
          // `hitl.requested` broadcast below, for the same reason `prompt` is not: it carries
          // input values.
          ...(confirmText === undefined ? {} : { confirmText }),
          // The `engine.askStream` run this prompt interrupts, so its client can show that answer as
          // waiting. Only to the connection that already holds the id, and NOT in the broadcast below.
          ...(streamId === undefined ? {} : { streamId }),
        },
      };
      write(notif);
      // OBSERVATION ONLY, and additive: `consent.request` above stays unicast to the acting
      // client, to the same one recipient, with additive fields only (`actionType`, `streamId`) — so consent semantics (who is
      // asked, who may answer, and what they see) are untouched.
      //
      // The broadcast below carries `{requestId, actionType}`, never `prompt`. `prompt` is built
      // by `engine/executor/consent-display.ts`'s `formatConsentPrompt`, which stringifies the redacted `details`
      // object straight into its text (channel names, message bodies, recipients, file paths —
      // whatever the action payload carries); `redactPayloadForConsentDisplay` masks only
      // secret-LOOKING key names (token/key/secret/password/credential/bearer/auth), so
      // everything else survives verbatim — and a user-MCP action (I42) is shown with NO
      // masking at all (`consentDisplayPayload`). Broadcasting `prompt` would hand every connected
      // session — not only the one the gateway is asking — the argument values of an action
      // nobody has approved yet. `actionType` gives a passive observer (`nimbus tail`) what KIND
      // of action is pending without any of that riding along.
      emitGatewayEvent("hitl.requested", { requestId, actionType: actionType ?? "unknown" });
      // The consent hop: a fixed-text OS toast naming only the action TYPE, for the same reason
      // the broadcast above omits `prompt`. A no-op until wiring sets a notifier; never throws.
      notifyApprovalPending({ source: "executor", actionType });
    });
    // A request whose caller stopped waiting (a dropped turn, an abandoned test) still times out
    // after the owner-prompt bound; mark its rejection handled so that is never an unhandled
    // rejection in whatever runs next. A caller that awaits `request` still receives it.
    request.catch(() => {});
    return request;
  }

  handleRespond(clientId: string, params: unknown): { code: number; message: string } | null {
    if (!this.mayAnswer(clientId)) {
      this.dropPendingOf(clientId, MAY_NOT_APPROVE_REASON);
      return { code: -32000, message: `ERR_CONSENT_FORBIDDEN_CLIENT: ${MAY_NOT_APPROVE_REASON}` };
    }
    if (typeof params !== "object" || params === null || Array.isArray(params)) {
      return { code: -32602, message: "Invalid params" };
    }
    const o = params as Record<string, unknown>;
    if (typeof o["requestId"] !== "string" || typeof o["approved"] !== "boolean") {
      return { code: -32602, message: "Invalid params" };
    }
    const typed = o["typed"];
    if (
      typed !== undefined &&
      (typeof typed !== "string" || typed.length > CONSENT_TYPED_MAX_LENGTH)
    ) {
      return { code: -32602, message: "Invalid params" };
    }
    const entry = this.pending.get(o["requestId"]);
    if (entry?.clientId !== clientId) {
      return { code: -32602, message: "Unknown or foreign consent request" };
    }
    this.pending.delete(o["requestId"]);
    clearTimeout(entry.timer);
    // SA1 (spec § 6.1): the client reports where the answer came from. Absent (an older client) is
    // `unknown`; any other value than the three a client may report is malformed, and a malformed
    // reply is a DENIAL (fail closed). The request is settled either way, never left hanging.
    const reported = o["answerSource"];
    const answerSource: AnswerSource = isReportedAnswerSource(reported) ? reported : "unknown";
    const known = reported === undefined || answerSource !== "unknown";
    const approved = known && o["approved"];
    // A plain request ignores `typed`; a confirm request without one is a mismatch for the executor.
    entry.resolve({
      approved,
      typed: entry.confirm ? (typed ?? "") : "",
      answerSource,
    });
    emitGatewayEvent("hitl.resolved", { requestId: o["requestId"], approved });
    return known ? null : { code: -32602, message: "Invalid params" };
  }

  /** A connection asked before it declared a kind that may not answer: its questions end as refused, not left waiting. */
  onKindDeclared(clientId: string): void {
    const asked = [...this.pending.values()].some((entry) => entry.clientId === clientId);
    if (asked && !this.mayAnswer(clientId)) this.dropPendingOf(clientId, MAY_NOT_APPROVE_REASON);
  }

  onClientDisconnect(clientId: string): void {
    this.dropPendingOf(clientId, "client disconnected");
  }

  private dropPendingOf(clientId: string, reason: string): void {
    const toRemove: string[] = [];
    for (const [requestId, entry] of this.pending) {
      if (entry.clientId === clientId) {
        toRemove.push(requestId);
      }
    }
    for (const requestId of toRemove) {
      const entry = this.pending.get(requestId);
      if (entry !== undefined) {
        this.pending.delete(requestId);
        clearTimeout(entry.timer);
        entry.reject(new ConsentDisconnectedError(reason, reason));
        emitGatewayEvent("hitl.resolved", {
          requestId,
          approved: false,
          reason,
        });
      }
    }
  }

  rejectAllPending(message: string, hitlAuditReason: string): void {
    const err = new ConsentDisconnectedError(message, hitlAuditReason);
    const snapshot = new Map(this.pending);
    this.pending.clear();
    // `.entries()`, not `.values()`: the key IS the requestId, and `hitl.resolved` is useless
    // without it. The existing loop discarded it because nothing needed it before.
    for (const [requestId, entry] of snapshot.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      emitGatewayEvent("hitl.resolved", { requestId, approved: false, reason: message });
    }
  }

  pendingCount(): number {
    return this.pending.size;
  }
}
