import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect } from "react";
import type { HitlRequest } from "../ipc/types";
import { useNimbusStore } from "../store";
import { useIpcSubscription } from "./useIpcSubscription";

/** A consent request as the shell sends it (`consent://request`, `get_pending_hitl`). */
export interface ConsentRequestPayload {
  request_id: string;
  prompt: string;
  details?: Record<string, unknown>;
  action_type?: string | null;
  confirm_text?: string | null;
  received_at_ms: number;
}

interface ConsentResolvedPayload {
  request_id: string;
  approved: boolean;
}

/** The store's request for one shell payload; optional fields are copied only when present. */
export function toHitlRequest(p: ConsentRequestPayload): HitlRequest {
  const request: HitlRequest = {
    requestId: p.request_id,
    prompt: p.prompt,
    receivedAtMs: p.received_at_ms,
  };
  if (p.details !== undefined) request.details = p.details;
  if (typeof p.action_type === "string") request.actionType = p.action_type;
  if (typeof p.confirm_text === "string" && p.confirm_text !== "")
    request.confirmText = p.confirm_text;
  return request;
}

/**
 * Keeps this window's pending-approval queue: the requests the shell already holds (read once on
 * mount), then each new request and each resolution as it arrives. Every window that shows the
 * queue runs it: the main window's layout and the HITL popup's own layout, which has no sidebar.
 */
export function useHitlFeed(): void {
  const enqueue = useNimbusStore((s) => s.enqueue);
  const resolveHitl = useNimbusStore((s) => s.resolve);

  const onConsentRequest = useCallback(
    (p: ConsentRequestPayload) => enqueue(toHitlRequest(p)),
    [enqueue],
  );
  useIpcSubscription<ConsentRequestPayload>("consent://request", onConsentRequest);

  const onConsentResolved = useCallback(
    (p: ConsentResolvedPayload) => resolveHitl(p.request_id, p.approved),
    [resolveHitl],
  );
  useIpcSubscription<ConsentResolvedPayload>("consent://resolved", onConsentResolved);

  useEffect(() => {
    invoke<ConsentRequestPayload[]>("get_pending_hitl")
      .then((list) => {
        for (const p of list ?? []) enqueue(toHitlRequest(p));
      })
      .catch(() => undefined);
    // Run once on mount only; enqueue is stable from zustand.
  }, [enqueue]);
}
