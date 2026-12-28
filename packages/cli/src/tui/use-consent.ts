import React from "react";

import { displayText } from "../lib/display-text.ts";
import { stripTerminalText } from "../lib/strip-terminal-text.ts";
import type { Clock } from "./clock.ts";
import type { useIpc } from "./ipc-context.ts";
import type { HitlRequest } from "./state.ts";
import type { TuiStore } from "./tui-store.ts";

interface ConsentDeps {
  readonly client: ReturnType<typeof useIpc>["client"];
  readonly logger: ReturnType<typeof useIpc>["logger"];
  readonly store: TuiStore;
  readonly clock: Clock;
}

interface IncomingRequest extends HitlRequest {
  /** The gateway wants an exact phrase typed, which the two-choice box cannot collect. */
  readonly needsTypedText: boolean;
}

/** A `consent.request` payload as the box needs it; `undefined` when it carries no id to answer. */
function parseConsentRequest(p: unknown): IncomingRequest | undefined {
  if (typeof p !== "object" || p === null) {
    return undefined;
  }
  const v = p as Record<string, unknown>;
  const { requestId, prompt, actionType, confirmText } = v;
  if (typeof requestId !== "string") {
    return undefined;
  }
  const label = typeof actionType === "string" ? stripTerminalText(actionType) : "action";
  return {
    requestId,
    prompt: typeof prompt === "string" ? displayText(prompt) : `Approve ${label}?`,
    label,
    needsTypedText: typeof confirmText === "string" && confirmText.length > 0,
  };
}

/** Answers one request; settles once the gateway has the answer, or has failed to take it. */
export type AnswerConsent = (request: HitlRequest, approved: boolean) => Promise<void>;

/**
 * Queues the gateway's `consent.request`s and returns the function that answers one with the
 * owner's key press. A request that needs a typed phrase is declined at once, as the CLI's own
 * `auto` answer: approving it is not possible here, and leaving it would only time out.
 */
export function useConsent(deps: ConsentDeps): AnswerConsent {
  const { client, logger, store, clock } = deps;
  // What was already sent: a request is answered once, however many keys reach it.
  const answeredRef = React.useRef(new Set<string>());

  const send = React.useCallback(
    (request: HitlRequest, approved: boolean, answerSource: "human" | "auto"): Promise<void> => {
      const { clears } = store.getState();
      return client
        .call("consent.respond", { requestId: request.requestId, approved, answerSource })
        .then(
          () => undefined,
          (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            logger.debug({ event: "tui.consent.error", err: msg }, "consent failed");
            // The conversation it belongs to was cleared away.
            if (store.getState().clears !== clears) {
              return;
            }
            store.dispatch({
              type: "note",
              text: `The gateway did not confirm your answer for ${request.label}: ${stripTerminalText(msg)}`,
            });
          },
        );
    },
    [client, logger, store],
  );

  React.useEffect(() => {
    client.onNotification("consent.request", (p) => {
      const incoming = parseConsentRequest(p);
      if (incoming === undefined) {
        return;
      }
      const { needsTypedText, ...request } = incoming;
      if (!needsTypedText) {
        store.dispatch({ type: "hitl-requested", request, at: clock.now() });
        return;
      }
      if (answeredRef.current.has(request.requestId)) {
        return;
      }
      answeredRef.current.add(request.requestId);
      store.dispatch({
        type: "note",
        text: `Declined ${request.label}: it needs a typed confirmation, which nimbus tui cannot take. Use nimbus ask for this action.`,
      });
      void send(request, false, "auto");
    });
  }, [client, store, clock, send]);

  return React.useCallback(
    (request, approved) => {
      if (answeredRef.current.has(request.requestId)) {
        return Promise.resolve();
      }
      answeredRef.current.add(request.requestId);
      // Changes nothing for a request a stop has already taken off the queue and written down.
      store.dispatch({
        type: "hitl-answered",
        requestId: request.requestId,
        approved,
        at: clock.now(),
      });
      return send(request, approved, "human");
    },
    [store, clock, send],
  );
}
