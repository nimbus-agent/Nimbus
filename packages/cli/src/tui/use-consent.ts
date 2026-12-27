import React from "react";

import { stripTerminalText } from "../lib/strip-terminal-text.ts";
import type { useIpc } from "./ipc-context.ts";
import type { ResultStreamEntry } from "./ResultStream.tsx";
import type { HitlRequest, tuiReducer } from "./state.ts";

interface ConsentDeps {
  readonly client: ReturnType<typeof useIpc>["client"];
  readonly logger: ReturnType<typeof useIpc>["logger"];
  readonly dispatch: React.Dispatch<Parameters<typeof tuiReducer>[1]>;
  readonly addEntry: (entry: ResultStreamEntry) => void;
}

interface IncomingRequest extends HitlRequest {
  /** The gateway wants an exact phrase typed, which the single-key banner cannot collect. */
  readonly needsTypedText: boolean;
}

/** Drops terminal control text but keeps the prompt's own lines. */
function displayText(s: string): string {
  return s
    .split("\n")
    .map((line) => stripTerminalText(line.replaceAll("\t", "  ")))
    .join("\n");
}

/** A `consent.request` payload as the banner needs it; `undefined` when it carries no id to answer. */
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

/** The banner for the first unanswered request, or `null` when there is none. */
export function formatHitlBanner(queue: readonly HitlRequest[]): string | null {
  const current = queue[0];
  if (current === undefined) {
    return null;
  }
  return `──[ consent required ]──\n${current.prompt}\n(1 of ${String(queue.length)} pending)`;
}

/** Answers one request; settles once the gateway has the answer, or has failed to take it. */
type AnswerConsent = (request: HitlRequest, approved: boolean) => Promise<void>;

/**
 * Queues the gateway's `consent.request`s for the banner and returns the function that answers one
 * with the owner's key press. A request that needs a typed phrase is declined at once, as the CLI's
 * own `auto` answer: approving it is not possible here, and leaving it would only time out.
 */
export function useConsent(deps: ConsentDeps): AnswerConsent {
  const { client, logger, dispatch, addEntry } = deps;
  // Two keys in one stdin chunk reach the same render's handler: the second must not answer again.
  const answeredRef = React.useRef(new Set<string>());

  const respond = React.useCallback(
    (
      request: HitlRequest,
      answer: { approved: boolean; answerSource: "human" | "auto" },
      outcome: ResultStreamEntry,
    ): Promise<void> => {
      if (answeredRef.current.has(request.requestId)) {
        return Promise.resolve();
      }
      answeredRef.current.add(request.requestId);
      dispatch({ type: "hitl-answered", requestId: request.requestId });
      return client.call("consent.respond", { requestId: request.requestId, ...answer }).then(
        () => {
          addEntry(outcome);
        },
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          logger.debug({ event: "tui.consent.error", err: msg }, "consent failed");
          addEntry({
            kind: "error",
            text: `The gateway did not confirm your answer for ${request.label}: ${stripTerminalText(msg)}`,
          });
        },
      );
    },
    [client, logger, dispatch, addEntry],
  );

  React.useEffect(() => {
    client.onNotification("consent.request", (p) => {
      const incoming = parseConsentRequest(p);
      if (incoming === undefined) {
        return;
      }
      const { needsTypedText, ...request } = incoming;
      if (needsTypedText) {
        void respond(
          request,
          { approved: false, answerSource: "auto" },
          {
            kind: "error",
            text: `Declined ${request.label}: it needs a typed confirmation, which nimbus tui cannot take. Use nimbus ask for this action.`,
          },
        );
        return;
      }
      dispatch({ type: "hitl-requested", request });
    });
  }, [client, dispatch, respond]);

  return React.useCallback(
    (request, approved) =>
      respond(
        request,
        { approved, answerSource: "human" },
        {
          kind: "hitl-outcome",
          text: approved ? `✓ approved ${request.label}` : `✗ rejected ${request.label}`,
        },
      ),
    [respond],
  );
}
