import React from "react";

import type { useIpc } from "./ipc-context.ts";
import type { HitlRequest, tuiReducer } from "./state.ts";

type Client = ReturnType<typeof useIpc>["client"];
type Dispatch = React.Dispatch<Parameters<typeof tuiReducer>[1]>;

function isStreamTokenPayload(p: unknown): p is { streamId: string; text: string } {
  if (typeof p !== "object" || p === null) {
    return false;
  }
  const v = p as Record<string, unknown>;
  return typeof v["streamId"] === "string" && typeof v["text"] === "string";
}

function isStreamDonePayload(p: unknown): p is { streamId: string } {
  if (typeof p !== "object" || p === null) {
    return false;
  }
  const v = p as Record<string, unknown>;
  return typeof v["streamId"] === "string";
}

function isStreamErrorPayload(p: unknown): p is { streamId: string; error: string } {
  if (typeof p !== "object" || p === null) {
    return false;
  }
  const v = p as Record<string, unknown>;
  return typeof v["streamId"] === "string" && typeof v["error"] === "string";
}

function isHitlBatchPayload(p: unknown): p is { batchId: string; requests: HitlRequest[] } {
  if (typeof p !== "object" || p === null) {
    return false;
  }
  const v = p as Record<string, unknown>;
  if (typeof v["batchId"] !== "string") {
    return false;
  }
  if (!Array.isArray(v["requests"])) {
    return false;
  }
  return v["requests"].every((r) => {
    if (typeof r !== "object" || r === null) {
      return false;
    }
    const rr = r as Record<string, unknown>;
    return typeof rr["actionId"] === "string" && typeof rr["action"] === "string";
  });
}

/** Feeds the gateway's stream and consent notifications into the TUI state. */
export function useGatewayEvents(client: Client, dispatch: Dispatch): void {
  React.useEffect(() => {
    client.onNotification("engine.streamToken", (p) => {
      if (isStreamTokenPayload(p)) {
        dispatch({ type: "stream-token", streamId: p.streamId, text: p.text });
      }
    });
    client.onNotification("engine.streamDone", (p) => {
      if (isStreamDonePayload(p)) {
        dispatch({ type: "stream-done", streamId: p.streamId });
      }
    });
    client.onNotification("engine.streamError", (p) => {
      if (isStreamErrorPayload(p)) {
        dispatch({ type: "stream-error", streamId: p.streamId, error: p.error });
      }
    });
    client.onNotification("agent.hitlBatch", (p) => {
      if (isHitlBatchPayload(p)) {
        dispatch({ type: "hitl-requested", batchId: p.batchId, requests: p.requests });
      }
    });
  }, [client, dispatch]);
}
